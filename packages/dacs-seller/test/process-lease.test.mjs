import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { leaseHolderState, leaseState, PROCESS_LEASE_ID, PROCESS_NAMESPACE, ProcessLeaseError, takeLease } from '../src/dacs/process-lease.mjs';
import { acquireSellerStateLock, SELLER_STATE_LOCK_FILE, SELLER_STATE_LOCK_REFUSALS } from '../src/devnet-demo/seller-state-lock.mjs';

const WORKER = new URL('./helpers/lease-worker.mjs', import.meta.url);
const directory = async t => { const path = await mkdtemp(join(tmpdir(), 'TEST-seller-lease-')); t.after(() => rm(path, { recursive: true, force: true })); return path; };
const lockPath = dir => join(dir, SELLER_STATE_LOCK_FILE);
// The message ends with the exact path of the lock file that refused.
const refusedAt = (dir, reason) => error => error.code === 'seller_state_locked' && error.reason === reason
  && error.message === `${SELLER_STATE_LOCK_REFUSALS[reason]}; lock file: ${lockPath(fs.realpathSync(dir))}`;
// Starts a lease-worker child in `mode`; resolves with its report and child.
async function worker(t, dir, mode, ...args) {
  const child = fork(WORKER, [dir, mode, ...args], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const [report] = await once(child, 'message');
  return { ...report, child };
}
const kill = async child => { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; };
// A lock left by a holder that was killed while holding it; returns its text and record.
async function deadHolder(t, dir) {
  const holder = await worker(t, dir, 'lock');
  assert.equal(holder.outcome, 'taken');
  await kill(holder.child);
  const text = await readFile(lockPath(dir), 'utf8');
  return { text, record: JSON.parse(text), holder };
}
// Makes the next call of fs[name] whose arguments match fail once with EIO.
function faultOnce(t, name, matches = () => true) {
  const real = fs[name];
  let fired = false;
  fs[name] = function (...args) {
    if (!fired && matches(...args)) { fired = true; throw Object.assign(new Error(`TEST injected ${name} fault`), { code: 'EIO' }); }
    return real.apply(this, args);
  };
  syncBuiltinESMExports();
  t.after(() => { fs[name] = real; syncBuiltinESMExports(); });
}
// Whether anything is at path: a file, a directory or a link. Any error but ENOENT is thrown.
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });

test('this host gives the process a boot and namespace identity', () => {
  assert(PROCESS_NAMESPACE?.boot && PROCESS_NAMESPACE.start, 'TEST requires Linux boot identity');
});

test('a live holder process keeps the lock; once it is killed the lock is taken over', async t => {
  const dir = await directory(t), holder = await worker(t, dir, 'lock');
  assert.equal(holder.outcome, 'taken');
  await assert.rejects(acquireSellerStateLock(dir), refusedAt(dir, 'held'));
  await kill(holder.child);
  const lock = await acquireSellerStateLock(dir);
  assert.equal(JSON.parse(await readFile(lockPath(dir), 'utf8')).process, PROCESS_LEASE_ID);
  lock.release();
  assert.equal(await exists(lockPath(dir)), false);
});

for (const start of ['empty', 'dead-holder']) {
  test(`six concurrent starters on a ${start} directory: exactly one wins, the rest are refused as held`, async t => {
    const dir = await directory(t);
    if (start === 'dead-holder') await deadHolder(t, dir);
    const reports = await Promise.all(Array.from({ length: 6 }, () => worker(t, dir, 'lock')));
    assert.deepEqual(reports.map(r => r.outcome).sort(), ['held', 'held', 'held', 'held', 'held', 'taken']);
    const winner = reports.find(r => r.outcome === 'taken');
    assert.equal(JSON.parse(await readFile(lockPath(dir), 'utf8')).process, winner.process);
  });
}

test('a crash inside the takeover section leaves nothing that blocks the next start', async t => {
  const dir = await directory(t), { text } = await deadHolder(t, dir);
  const section = await worker(t, dir, 'section');
  assert.equal(section.outcome, 'taken');
  await assert.rejects(acquireSellerStateLock(dir), refusedAt(dir, 'held'));
  assert.equal(await readFile(lockPath(dir), 'utf8'), text);
  await kill(section.child);
  (await acquireSellerStateLock(dir)).release();
});

test('a second acquire in this process is held and leaves the lock bytes unchanged; release frees it', async t => {
  const dir = await directory(t), first = await acquireSellerStateLock(dir), before = await readFile(lockPath(dir));
  await assert.rejects(acquireSellerStateLock(dir), refusedAt(dir, 'held'));
  assert.deepEqual(await readFile(lockPath(dir)), before);
  first.release(); first.release();
  (await acquireSellerStateLock(dir)).release();
});

test('the lease is taken once and stays held, seen from a child, across repeated acquisitions', async t => {
  const dir = await directory(t);
  for (let round = 0; round < 3; round++) (await acquireSellerStateLock(dir)).release();
  assert.equal(leaseState(dir, PROCESS_LEASE_ID), 'held');
  assert.deepEqual(await readdir(join(dir, 'holders')), [`${PROCESS_LEASE_ID}.sqlite`]);
  assert.equal((await worker(t, dir, 'probe', PROCESS_LEASE_ID)).outcome, 'held');
});

test('an alias path or a trailing slash reaches the same lease and the same lock', async t => {
  const dir = fs.realpathSync(await directory(t)), alias = `${dir}-alias`;
  await symlink(dir, alias); t.after(() => rm(alias, { force: true }));
  assert.equal(takeLease(`${alias}/`), PROCESS_LEASE_ID);
  const lock = await acquireSellerStateLock(dir); t.after(() => lock.release());
  assert.equal(takeLease(`${dir}/`), PROCESS_LEASE_ID);
  await assert.rejects(acquireSellerStateLock(alias), refusedAt(dir, 'held'));
  assert.deepEqual(await readdir(join(dir, 'holders')), [`${PROCESS_LEASE_ID}.sqlite`]);
});

test('records of another boot, another host, no identity or another shape are doubt and are left in place', async t => {
  const dir = await directory(t), { record } = await deadHolder(t, dir);
  const variants = {
    'another boot': { ...record, namespace: { ...record.namespace, boot: randomUUID() } },
    'another host': { ...record, host: `${record.host}-TEST-other` },
    'no identity': { ...record, namespace: null },
    'v1 format': { ...record, format: 'dacs-seller-state-lock/v1' },
    'numeric start': { ...record, namespace: { ...record.namespace, start: Number(record.namespace.start) } },
    'string pid': { ...record, pid: String(record.pid) },
    'coerced acquiredAt': { ...record, acquiredAt: String(record.acquiredAt) },
    'extra key': { ...record, bootId: record.namespace.boot },
    'missing key': Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'host')),
    'extra namespace key': { ...record, namespace: { ...record.namespace, time: '0' } },
  };
  for (const [name, variant] of Object.entries(variants)) {
    const text = JSON.stringify(variant);
    await writeFile(lockPath(dir), text);
    await assert.rejects(acquireSellerStateLock(dir), refusedAt(dir, 'doubt'), name);
    assert.equal(await readFile(lockPath(dir), 'utf8'), text, name);
  }
  for (const text of ['', 'TEST not JSON', '[]', 'null']) {
    await writeFile(lockPath(dir), text);
    await assert.rejects(acquireSellerStateLock(dir), refusedAt(dir, 'doubt'), JSON.stringify(text));
  }
});

test('a clock value that is not a non-negative safe integer is refused before anything is written', async t => {
  const values = { NaN, 'a fraction': 1.5, 'a negative integer': -1, 'a string': '5', 'Infinity': Infinity, 'an unsafe integer': 2 ** 53, 'undefined': undefined, 'null': null };
  for (const [name, value] of Object.entries(values)) {
    const dir = await directory(t);
    await assert.rejects(acquireSellerStateLock(dir, { now: () => value }), { name: 'TypeError', message: /non-negative safe integer/ }, name);
    assert.deepEqual(await readdir(dir), [], name);
  }
  const dir = await directory(t);
  await assert.rejects(acquireSellerStateLock(dir, { now: () => 1.5 }), { message: /got 1\.5$/ });
  await assert.rejects(acquireSellerStateLock(dir, { now: () => 'TEST-clock' }), { message: /got string$/ });
});

test('a lock taken with a whole-number clock value records it and is read back as held', async t => {
  for (const at of [0, 1_700_000_000_000, Number.MAX_SAFE_INTEGER]) {
    const dir = await directory(t), lock = await acquireSellerStateLock(dir, { now: () => at });
    assert.equal(JSON.parse(await readFile(lockPath(dir), 'utf8')).acquiredAt, at);
    await assert.rejects(acquireSellerStateLock(dir), refusedAt(dir, 'held'));
    lock.release();
  }
});

test('a record whose lease file is missing is doubt, whatever its PID shows', async t => {
  const dir = await directory(t), { record } = await deadHolder(t, dir);
  await writeFile(lockPath(dir), JSON.stringify({ ...record, process: randomUUID() }));
  await assert.rejects(acquireSellerStateLock(dir), refusedAt(dir, 'doubt'));
});

test('a PID or start-time read never proves an exit; it only keeps a holder live', async t => {
  const dir = await directory(t), live = await worker(t, dir, 'lease'), dead = await worker(t, dir, 'lease');
  await kill(dead.child);
  const hidden = () => { throw Object.assign(new Error('TEST hidden by hidepid'), { code: 'ENOENT' }); };
  const denied = () => { throw Object.assign(new Error('TEST refused'), { code: 'EPERM' }); };
  const shifted = () => `TEST (node) ${'0 '.repeat(19)}1`;
  // This namespace with /proc naming its PIDs, and as seen through an ancestor's /proc.
  const self = { ...PROCESS_NAMESPACE, pids: 'proc' }, ancestor = { ...PROCESS_NAMESPACE, pids: null };
  const missing = { process: randomUUID(), pid: dead.pid, namespace: dead.namespace };
  // Lease held: whatever the PID shows, including a start shifted by a time namespace.
  for (const readStat of [hidden, denied, shifted]) assert.equal(leaseHolderState(dir, live, { self, readStat }), 'live');
  assert.equal(leaseHolderState(dir, { ...live, namespace: { ...live.namespace, start: '1' } }), 'live');
  // Lease unproven: an absent, hidden, unreadable or restarted PID is never exit evidence.
  for (const readStat of [hidden, denied, shifted]) assert.equal(leaseHolderState(dir, missing, { self, readStat }), 'lease-unproven');
  for (const readStat of [hidden, denied]) assert.equal(leaseHolderState(dir, { ...missing, pid: process.pid }, { self, readStat }), 'live');
  assert.equal(leaseHolderState(dir, { ...missing, pid: process.pid }, { self, readStat: shifted }), 'lease-unproven');
  for (const pid of [dead.pid, process.pid]) assert.equal(leaseHolderState(dir, { ...missing, pid }, { self: ancestor }), 'lease-unproven');
  // Lease free: a PID that still runs something whose start can't be read stays live.
  const reused = { ...dead, pid: process.pid };
  for (const readStat of [hidden, denied]) assert.equal(leaseHolderState(dir, reused, { self, readStat }), 'live');
  assert.equal(leaseHolderState(dir, { ...reused, namespace: PROCESS_NAMESPACE }, { self }), 'live');
  assert.equal(leaseHolderState(dir, reused, { self, readStat: shifted }), 'exited');
  assert.equal(leaseHolderState(dir, dead, { self }), 'exited');
  assert.equal(leaseHolderState(dir, { ...dead, namespace: { ...dead.namespace, boot: randomUUID() } }), 'other-boot');
  assert.equal(leaseHolderState(dir, { ...dead, namespace: null }), 'no-identity');
  assert.equal(leaseHolderState(dir, dead, { self: null }), 'no-identity');
  assert.equal(leaseHolderState(dir, { process: PROCESS_LEASE_ID, pid: 1, namespace: null }), 'this-process');
});

test('BSD-shaped identities: only the same kernel boot with a free lease is exited', async t => {
  const dir = await directory(t), dead = await worker(t, dir, 'lease');
  await kill(dead.child);
  const self = { ns: '0', boot: 'bt1700000000', start: '1700000100', pids: 'ps' };
  const holder = { process: dead.process, pid: dead.pid, namespace: { ns: '0', boot: 'bt1700000000', start: '1700000050' } };
  assert.equal(leaseHolderState(dir, holder, { self }), 'exited');
  assert.equal(leaseHolderState(dir, { ...holder, namespace: { ...holder.namespace, boot: 'bt1700000001' } }, { self }), 'other-boot');
  assert.equal(leaseHolderState(dir, { ...holder, process: randomUUID() }, { self }), 'lease-unproven');
  assert.equal(leaseHolderState(dir, { ...holder, namespace: null }, { self }), 'no-identity');
});

test('a holder recorded in another PID namespace on this boot is exited when its lease is free, and live when it is held', async t => {
  const dir = await directory(t), live = await worker(t, dir, 'lease'), dead = await worker(t, dir, 'lease');
  await kill(dead.child);
  const self = { ...PROCESS_NAMESPACE, pids: 'proc' };
  const elsewhere = { ...PROCESS_NAMESPACE, ns: `${PROCESS_NAMESPACE.ns}0` };
  // Its PID here runs a process with the recorded start; in its own namespace that PID is not this one.
  const sharedPid = { process: dead.process, pid: process.pid, namespace: elsewhere };
  assert.equal(leaseHolderState(dir, sharedPid, { self }), 'exited');
  assert.equal(leaseHolderState(dir, { ...dead, namespace: { ...dead.namespace, ns: elsewhere.ns } }, { self }), 'exited');
  assert.equal(leaseHolderState(dir, { ...live, pid: process.pid, namespace: { ...live.namespace, ns: elsewhere.ns } }, { self }), 'live');
});

test('a starter still entering the takeover section does not stop another from taking over', async t => {
  const dir = await directory(t);
  await deadHolder(t, dir);
  // Another starter, stopped after the shared lock every SQLite transaction begins with.
  const other = new Database(join(dir, 'holders', 'takeover.sqlite'));
  t.after(() => other.close());
  other.exec('PRAGMA journal_mode=MEMORY; BEGIN; SELECT 1 FROM sqlite_schema');
  const lock = await acquireSellerStateLock(dir);
  assert.equal(lock.held(), true);
  lock.release();
});

test("takeLease keeps SQLite's own error as the cause when it can't lock the new lease file", async t => {
  const dir = await directory(t), exec = Database.prototype.exec, busy = Object.assign(new Error('TEST database is locked'), { code: 'SQLITE_BUSY' });
  Database.prototype.exec = function (sql) { if (sql.includes('BEGIN EXCLUSIVE')) throw busy; return exec.call(this, sql); };
  try {
    assert.throws(() => takeLease(dir), error => error instanceof ProcessLeaseError && error.code === 'seller_state_lease_unavailable' && error.cause === busy);
  } finally { Database.prototype.exec = exec; }
  assert.equal(takeLease(dir), PROCESS_LEASE_ID);
});

test('leases that cannot be checked are never free', async t => {
  const dir = await directory(t), dead = await worker(t, dir, 'lease');
  await kill(dead.child);
  assert.equal(leaseState(dir, dead.process), 'free');
  assert.equal(leaseState(dir, randomUUID()), 'unchecked');
  await writeFile(join(dir, 'TEST-escape.sqlite'), '', { mode: 0o600 });
  assert.equal(leaseState(dir, '../TEST-escape'), 'unchecked');
  await chmod(join(dir, 'holders', `${dead.process}.sqlite`), 0o644);
  assert.equal(leaseState(dir, dead.process), 'unchecked');
});

test('takeLease refuses an unsafe holders directory, an existing lease file or a non-directory, and registers nothing', async t => {
  const open = await directory(t);
  await mkdir(join(open, 'holders')); await chmod(join(open, 'holders'), 0o755);
  assert.throws(() => takeLease(open), { code: 'seller_state_directory_unsafe' });
  const taken = await directory(t);
  await mkdir(join(taken, 'holders'), { mode: 0o700 });
  await writeFile(join(taken, 'holders', `${PROCESS_LEASE_ID}.sqlite`), '', { mode: 0o600 });
  for (let round = 0; round < 2; round++) assert.throws(() => takeLease(taken), error => error.code === 'seller_state_lease_unavailable' && error.cause?.code === 'EEXIST');
  await writeFile(join(open, 'TEST-file'), '');
  assert.throws(() => takeLease(join(open, 'TEST-file')), { code: 'seller_state_directory_unsafe' });
});

test('takeLease on a missing directory throws the filesystem error, creates nothing and registers nothing', async t => {
  const missing = join(await directory(t), 'TEST-missing');
  assert.throws(() => takeLease(missing), error => error.code === 'ENOENT' && !(error instanceof ProcessLeaseError));
  assert.equal(await exists(missing), false);
  await mkdir(missing);
  assert.equal(takeLease(missing), PROCESS_LEASE_ID);
  // Had the failed call registered the directory, this one would make no lease file.
  // The file is listed, not read: closing a second descriptor for it would drop the lock.
  assert.deepEqual(await readdir(join(missing, 'holders')), [`${PROCESS_LEASE_ID}.sqlite`]);
});

test('a fault while taking a lease removes the file it created, and the next takeLease works', async t => {
  const dir = await directory(t);
  faultOnce(t, 'fchmodSync');
  assert.throws(() => takeLease(dir), { code: 'EIO', message: 'TEST injected fchmodSync fault' });
  assert.deepEqual(await readdir(join(dir, 'holders')), []);
  assert.equal(takeLease(dir), PROCESS_LEASE_ID);
  assert.equal(leaseState(dir, PROCESS_LEASE_ID), 'held');
});

test('a fault reading the new lease file\'s identity removes the file, and the next takeLease works', async t => {
  const dir = await directory(t);
  faultOnce(t, 'fstatSync');
  assert.throws(() => takeLease(dir), { code: 'EIO', message: 'TEST injected fstatSync fault' });
  assert.deepEqual(await readdir(join(dir, 'holders')), []);
  assert.equal(takeLease(dir), PROCESS_LEASE_ID);
  assert.equal(leaseState(dir, PROCESS_LEASE_ID), 'held');
});

test('a fault checking the new lease file at its path removes the file, and the next takeLease works', async t => {
  const dir = await directory(t), path = join(dir, 'holders', `${PROCESS_LEASE_ID}.sqlite`);
  faultOnce(t, 'lstatSync', file => file === path);
  assert.throws(() => takeLease(dir), { code: 'EIO', message: 'TEST injected lstatSync fault' });
  assert.deepEqual(await readdir(join(dir, 'holders')), []);
  assert.equal(takeLease(dir), PROCESS_LEASE_ID);
});

test('a failed takeLease keeps its own error when the identity read, the close and the removal all fail', async t => {
  const dir = await directory(t);
  faultOnce(t, 'fstatSync');
  faultOnce(t, 'closeSync');
  faultOnce(t, 'unlinkSync');
  assert.throws(() => takeLease(dir), { message: 'TEST injected fstatSync fault' });
});

test('a failed takeLease keeps its own error when closing the descriptor also fails', async t => {
  const dir = await directory(t);
  faultOnce(t, 'fchmodSync');
  faultOnce(t, 'closeSync');
  assert.throws(() => takeLease(dir), { message: 'TEST injected fchmodSync fault' });
  assert.deepEqual(await readdir(join(dir, 'holders')), []);
});

test('a failed takeLease leaves a file that replaced its own at the lease path', async t => {
  const dir = await directory(t), path = join(dir, 'holders', `${PROCESS_LEASE_ID}.sqlite`);
  faultOnce(t, 'fchmodSync', () => { fs.unlinkSync(path); fs.writeFileSync(path, 'TEST other file', { mode: 0o600 }); return true; });
  assert.throws(() => takeLease(dir), { code: 'EIO' });
  assert.equal(await readFile(path, 'utf8'), 'TEST other file');
});

const isFile = fd => fs.fstatSync(fd).isFile(), isDirectory = fd => fs.fstatSync(fd).isDirectory();
for (const [name, fault] of [['temporary sync', ['fsyncSync', isFile]], ['link', ['linkSync']], ['directory sync', ['fsyncSync', isDirectory]]]) {
  test(`a fault at ${name} leaves no published lock, and the next acquire works`, async t => {
    const dir = await directory(t);
    takeLease(dir);
    faultOnce(t, ...fault);
    await assert.rejects(acquireSellerStateLock(dir), { code: 'EIO' });
    assert.equal(await exists(lockPath(dir)), false);
    assert.deepEqual((await readdir(dir)).sort(), ['holders']);
    (await acquireSellerStateLock(dir)).release();
  });
}

for (const [name, fault] of [['rename', ['renameSync']], ['directory sync', ['fsyncSync', isDirectory]]]) {
  test(`a fault at takeover ${name} leaves the old lock or none, and the next acquire takes over`, async t => {
    const dir = await directory(t), { text } = await deadHolder(t, dir);
    faultOnce(t, ...fault);
    await assert.rejects(acquireSellerStateLock(dir), { code: 'EIO' });
    const left = await readFile(lockPath(dir), 'utf8').catch(() => null);
    assert(left === null || left === text, 'TEST no lock of this acquisition is left');
    (await acquireSellerStateLock(dir)).release();
  });
}

test('a lock that a live holder replaced after it was judged exited is judged again inside the takeover section', async t => {
  const dir = fs.realpathSync(await directory(t)), path = lockPath(dir), { text, record } = await deadHolder(t, dir);
  const live = await worker(t, dir, 'lease');
  const replaced = JSON.stringify({ ...record, process: live.process, pid: live.pid });
  const real = fs.readFileSync;
  let first = true;
  fs.readFileSync = function (file, ...rest) {
    if (file === path && first) { first = false; fs.writeFileSync(path, replaced); return text; }
    return real.call(this, file, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.readFileSync = real; syncBuiltinESMExports(); });
  await assert.rejects(acquireSellerStateLock(dir), refusedAt(dir, 'held'));
  assert.equal(real(path, 'utf8'), replaced);
});

test('a stale handle never removes a later holder', async t => {
  const dir = await directory(t), first = await acquireSellerStateLock(dir, { now: () => 1 });
  first.release();
  // The same record bytes as the released handle's.
  const second = await acquireSellerStateLock(dir, { now: () => 1 });
  const text = await readFile(lockPath(dir), 'utf8');
  first.release();
  assert.equal(await readFile(lockPath(dir), 'utf8'), text);
  await writeFile(lockPath(dir), 'TEST another holder');
  second.release();
  assert.equal(await readFile(lockPath(dir), 'utf8'), 'TEST another holder');
});

test('a release whose removal failed keeps the lock and succeeds when called again', async t => {
  const dir = await directory(t), lock = await acquireSellerStateLock(dir);
  faultOnce(t, 'unlinkSync', file => file === lock.path);
  assert.throws(() => lock.release(), { code: 'EIO' });
  assert.equal(await exists(lock.path), true);
  lock.release();
  assert.equal(await exists(lock.path), false);
  (await acquireSellerStateLock(dir)).release();
});

test('a release whose directory sync failed syncs the directory again when called again', async t => {
  const dir = await directory(t), lock = await acquireSellerStateLock(dir);
  const real = fs.fsyncSync;
  faultOnce(t, 'fsyncSync', isDirectory);
  assert.throws(() => lock.release(), { code: 'EIO' });
  assert.equal(await exists(lock.path), false);
  let directorySyncs = 0;
  fs.fsyncSync = function (fd) { if (isDirectory(fd)) directorySyncs++; return real.call(this, fd); };
  syncBuiltinESMExports();
  t.after(() => { fs.fsyncSync = real; syncBuiltinESMExports(); });
  lock.release();
  assert.equal(directorySyncs, 1);
  lock.release();
  assert.equal(directorySyncs, 1);
});

test('a lock released between the failed link and its read gets one fresh attempt', async t => {
  const dir = fs.realpathSync(await directory(t)), path = lockPath(dir);
  takeLease(dir);
  const real = fs.readFileSync;
  let vanish = 1;
  fs.readFileSync = function (file, ...rest) {
    if (file === path) { if (vanish-- > 0) fs.unlinkSync(path); throw Object.assign(new Error('TEST gone'), { code: 'ENOENT' }); }
    return real.call(this, file, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.readFileSync = real; syncBuiltinESMExports(); });
  await writeFile(path, 'TEST released lock');
  const lock = await acquireSellerStateLock(dir);
  assert.equal(await exists(path), true);
  fs.readFileSync = real; syncBuiltinESMExports();
  lock.release();
  vanish = 0;
  fs.readFileSync = function (file, ...rest) { if (file === path) throw Object.assign(new Error('TEST gone'), { code: 'ENOENT' }); return real.call(this, file, ...rest); };
  syncBuiltinESMExports();
  await writeFile(path, 'TEST flickering lock');
  await assert.rejects(acquireSellerStateLock(dir), refusedAt(dir, 'doubt'));
});

test('both modules import without the Node 22-only SQLite builtin', async () => {
  const child = fork(new URL('./helpers/minimum-node-import.mjs', import.meta.url), [], { execArgv: ['--experimental-loader', new URL('./helpers/minimum-node-loader.mjs', import.meta.url).href], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let error = ''; child.stderr.on('data', data => { error += data; });
  const [code] = await once(child, 'exit'); assert.equal(code, 0, error);
});
