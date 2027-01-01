// `dacs-seller status`: what it shows of a seller data directory, the bounds on what it reads, and that it only reads. Status runs
// through `main` in this process under the guard fixture, unless a test runs the bin in a child. The read spy is imported first,
// so the seller modules loaded below use the counting SQLite constructors. The start harness runs `start` in a child
// process, which then holds the state lock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installStatusReadSpy, snapshotTree, writesWith } from './helpers/status-read-spy.mjs';
import { importSellerKey, loaderSpy } from './helpers/seller-key-fixture.mjs';
import { heldNodeOptions } from './helpers/kit-guard-fixture-register.mjs';

// Capture the first require before the seller imports. A later ESM import could replace the constructor and hide a missed open.
const { DatabaseSync: RequiredDatabaseSync } = createRequire(import.meta.url)('node:sqlite');

// The key module loads first, with its secret loader served by the spy; then the start harness registers its redirects.
await importSellerKey();
const { runStartChild, startChildWorld } = await import('./helpers/cli-start-child.mjs');
const { holdSellerStateLock } = await import('./helpers/status-lock-holder.mjs');
const { identityDouble, mnemonicFor } = await import('./helpers/init-identity-fixture.mjs');
const { main } = await import('../src/cli/main.mjs');
const { runInit } = await import('../src/cli/init.mjs');
const { CONFIG_MAX_BYTES, SELLER_CONFIG_FILE, SELLER_KEY_FILE } = await import('../src/cli/config.mjs');
const { REPORT_DIRECTORY_MAX_ENTRIES, REPORT_FILE_MAX_BYTES, STATUS_ROW_LIMIT, readBoundedFile } = await import('../src/cli/report-limits.mjs');
const { MAX_RECORD_BYTES } = await import('../src/dacs/effect-history.mjs');
const { createOperationSuspensions } = await import('../src/dacs/operation-suspension.mjs');
const { PAYMENTS_PER_ORDER, PAYMENTS_TO_CHECK_DIRECTORY, recordPaymentToCheck } = await import('../src/dacs/payments-to-check.mjs');
const { leaseFile, PROCESS_NAMESPACE } = await import('../src/dacs/process-lease.mjs');
const { SELLER_ISSUANCE_JOURNALS } = await import('../src/devnet-demo/operator-approval.mjs');
const { recoveryKeyOf } = await import('../src/devnet-demo/retained-create-recovery.mjs');
const { HOLDER_LEASE_PROBE_MAX_BYTES, SELLER_STATE_LOCK_FILE } = await import('../src/devnet-demo/seller-state-lock.mjs');
const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');

const binPath = fileURLToPath(new URL('../bin/dacs-seller.mjs', import.meta.url));
const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
const CHILD_TIMEOUT_MS = 60_000;
const LOCK_FORMAT = 'dacs-seller-state-lock/v2';
// A read that returns at most this many bytes, standing for a file system that answers short reads.
const SHORT_READ_BYTES = 64;
// An ordinary report has no line for profile holds or domain links while there are none.
const NO_HOLDS = [];
const NO_PAYMENTS = ['payments-to-check: ok', '  none'];
const NO_WALLET = 'wallet: closed';
const FRESH = ['guard: on', 'kill: absent', 'suspensions: ok', '  none', 'lock: absent', 'approvals: ok', '  none', ...NO_HOLDS, ...NO_PAYMENTS, NO_WALLET];
const host = /^[A-Za-z0-9._:/-]{1,128}$/.test(hostname()) ? hostname() : JSON.stringify(hostname());

const sink = () => { const out = { text: '' }; out.write = (chunk) => { out.text += chunk; return true; }; return out; };
const askName = () => `${randomUUID()}.json`;
const pendingAsks = (dataDirectory) => join(dataDirectory, 'approvals', 'pending');
const suspensionsRoot = (dataDirectory) => join(dataDirectory, 'effects', 'suspensions');
const suspend = (dataDirectory, operationId) => createOperationSuspensions({ dataDirectory, now: Date.now }).suspend({ operationId, cause: 'seller_stopped', boundary: 'EB2' });
const suspensionRow = (operationId) => `  ${operationId} suspended cause=seller_stopped boundary=EB2 acknowledged=yes`;

const RECORD_LINE = /^(?:deployment-record: | {2}Paid orders )/;
/**
 * Runs `dacs-seller status` through main in this process: `{ status, stdout, stderr, lines, record }`. `record` is the deployment
 * record's section, which depends on the date, and `lines` every other line.
 */
async function status(dataDirectory) {
  const stdout = sink(), stderr = sink();
  const code = await main(['status', '--data-dir', dataDirectory], { stdout, stderr });
  const all = stdout.text.split('\n').filter((line) => line !== '');
  return { status: code, stdout: stdout.text, stderr: stderr.text, lines: all.filter((line) => !RECORD_LINE.test(line)), record: all.filter((line) => RECORD_LINE.test(line)) };
}

/** A private parent and its data directory, made by init unless `init` is false: `{ parent, dataDirectory }`. */
async function seller(t, { init = true } = {}) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-status-')));
  chmodSync(parent, 0o700);
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dataDirectory = join(parent, 'seller');
  if (init) await runInit({ dataDirectory, identity: identityDouble(), stdout: sink() });
  return { parent, dataDirectory };
}

/** Runs status under the read spy and checks it opened nothing for writing and changed nothing: `{ run, spy }`. */
async function readOnlyStatus(t, ...trees) {
  const before = trees.map(snapshotTree), spy = installStatusReadSpy();
  t.after(spy.restore);
  let run;
  try { run = await status(trees.at(-1)); } finally { spy.restore(); }
  assert.deepEqual(spy.opens.filter((open) => writesWith(open.flags)), [], 'no open asks to write');
  assert.deepEqual(spy.changes, [], 'no entry was created, renamed, linked, removed or truncated');
  assert.deepEqual(trees.map(snapshotTree), before, 'the trees are unchanged');
  return { run, spy };
}

// A lock record in the lock's own format for `fields` over this host and boot.
const lockRecord = (fields) => `${JSON.stringify({ format: LOCK_FORMAT, host: hostname(), process: randomUUID(), pid: process.pid,
  namespace: { ns: PROCESS_NAMESPACE.ns, boot: PROCESS_NAMESPACE.boot, start: PROCESS_NAMESPACE.start }, acquiredAt: Date.now(), ...fields })}\n`;

test('the status spy records opens from the first require of node:sqlite', () => {
  const spy = installStatusReadSpy();
  try {
    new RequiredDatabaseSync(':memory:').close();
    new RequiredDatabaseSync(':memory:', { readOnly: true }).close();
  } finally { spy.restore(); }
  assert.deepEqual(spy.sqliteOpens(), [
    { path: ':memory:', readonly: false },
    { path: ':memory:', readonly: true },
  ]);
});

test('status reports guard, KILL, lock holder and pending asks, while start runs and while it is stopped', { timeout: 120_000 }, async (t) => {
  const world = await startChildWorld(t), child = runStartChild(world);
  assert.ok(await child.host(), 'start listens');
  // The ask ages are fixed against one pinned clock, however long the child takes to stop.
  const now = Date.now(), asks = join(world.dataDirectory, 'approvals', 'pending');
  writeFileSync(join(world.dataDirectory, 'KILL'), '');
  mkdirSync(asks, { recursive: true, mode: 0o700 });
  t.mock.timers.enable({ apis: ['Date'], now });
  const ages = new Map([[askName(), 5], [askName(), 90]]);
  for (const [name, age] of ages) {
    writeFileSync(join(asks, name), '{}');
    const at = (now - age * 1000 - 500) / 1000;
    utimesSync(join(asks, name), at, at);
  }
  writeFileSync(join(asks, `${randomUUID()}.json.${process.pid}.${'0a'.repeat(6)}.tmp`), '{');
  const askRows = [...ages].sort(([left], [right]) => (left < right ? -1 : 1)).map(([name, age]) => `  ask ${name.slice(0, -'.json'.length)} age=${age}s`);

  const running = await status(world.dataDirectory);
  assert.equal(running.status, 0, running.stderr);
  assert.deepEqual(running.lines.filter((line) => !line.startsWith('lock: ')), ['guard: on', 'kill: present{kill-present}', 'suspensions: ok', '  none', 'approvals: ok', ...askRows, ...NO_HOLDS, ...NO_PAYMENTS, 'wallet: free']);
  assert.equal(running.lines[4].replace(/ age=\d+s /, ' age=<n>s '), `lock: held host=${host} pid=${child.pid} age=<n>s liveness=live`);
  assert.notEqual(child.pid, process.pid, 'the holder is the start child, not this process');

  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, { code: 0, signal: null });
  assert.deepEqual(readdirSync(world.dataDirectory).filter((name) => name === SELLER_STATE_LOCK_FILE), [], 'the stop removed the lock');
  await suspend(world.dataDirectory, 'TEST-operation');
  const stopped = await status(world.dataDirectory);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.deepEqual(stopped.lines, ['guard: on', 'kill: present{kill-present}', 'suspensions: ok', suspensionRow('TEST-operation'), 'lock: absent', 'approvals: ok', ...askRows, ...NO_HOLDS, ...NO_PAYMENTS, NO_WALLET]);
});

test('status opens every store read-only and creates no file, before init too', async (t) => {
  const { parent, dataDirectory } = await seller(t, { init: false });
  const before = snapshotTree(parent);
  assert.deepEqual(await status(dataDirectory), { status: 1, stdout: '', stderr: '{"code":"seller_data_directory_unavailable","reason":"ENOENT"}\n', lines: [], record: [] });
  assert.deepEqual(snapshotTree(parent), before, 'no data directory was created');

  await runInit({ dataDirectory, identity: identityDouble(), stdout: sink() });
  const fresh = await readOnlyStatus(t, parent, dataDirectory);
  assert.deepEqual({ status: fresh.run.status, lines: fresh.run.lines }, { status: 0, lines: FRESH });
  assert.deepEqual(fresh.spy.sqliteOpens(), []);

  const holder = await holdSellerStateLock(t, dataDirectory);
  assert.deepEqual(await holder.stop(), { code: 0, signal: null });
  writeFileSync(join(dataDirectory, 'KILL'), '');
  mkdirSync(pendingAsks(dataDirectory), { recursive: true, mode: 0o700 });
  const ask = askName();
  writeFileSync(join(pendingAsks(dataDirectory), ask), '{}');
  t.mock.timers.enable({ apis: ['Date'], now: Math.ceil(statSync(join(pendingAsks(dataDirectory), ask)).mtimeMs) });
  await suspend(dataDirectory, 'TEST-operation');
  const used = await readOnlyStatus(t, parent, dataDirectory);
  assert.equal(used.run.status, 0, used.run.stderr);
  assert.deepEqual(used.run.lines, ['guard: on', 'kill: present{kill-present}', 'suspensions: ok', suspensionRow('TEST-operation'), 'lock: absent', 'approvals: ok',
    `  ask ${ask.slice(0, -'.json'.length)} age=0s`, ...NO_HOLDS, ...NO_PAYMENTS, NO_WALLET]);
  assert.deepEqual(used.spy.sqliteOpens(), [], 'no lock file, so no lease was probed');

  const unguarded = snapshotTree(parent);
  const child = spawnSync(process.execPath, [binPath, 'status', '--data-dir', dataDirectory],
    { cwd: packageDirectory, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: { ...process.env, NODE_OPTIONS: heldNodeOptions() } });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.split('\n')[0], 'guard: off');
  assert.deepEqual(snapshotTree(parent), unguarded);

  assert(PROCESS_NAMESPACE?.boot && PROCESS_NAMESPACE.start, 'TEST requires Linux boot identity');
  const live = await holdSellerStateLock(t, dataDirectory);
  for (const [liveness, state] of [['live', 'held'], ['exited', 'exited']]) {
    if (liveness === 'exited') await live.kill();
    const { run, spy } = await readOnlyStatus(t, parent, dataDirectory);
    assert.match(run.lines[4], new RegExp(`^lock: ${state} host=\\S+ pid=${live.pid} age=\\d+s liveness=${liveness}$`));
    assert.deepEqual(spy.sqliteOpens(), [{ path: leaseFile(dataDirectory, live.leaseId), readonly: true }], 'only the lease probe opens SQLite, read-only');
  }
});

test('status shows at most STATUS_ROW_LIMIT rows per section with an elided count from a bounded aggregate, and the bytes and rows it reads stay within their bounds', async (t) => {
  const { parent, dataDirectory } = await seller(t);
  const spy = installStatusReadSpy();
  t.after(spy.restore);
  mkdirSync(pendingAsks(dataDirectory), { recursive: true, mode: 0o700 });
  for (let index = 0; index < STATUS_ROW_LIMIT + 3; index += 1) writeFileSync(join(pendingAsks(dataDirectory), askName()), '{}');
  for (let index = 0; index < STATUS_ROW_LIMIT + 2; index += 1) await suspend(dataDirectory, `TEST-operation-${String(index).padStart(2, '0')}`);
  const rows = await status(dataDirectory);
  const at = (name) => rows.lines.indexOf(`${name}: ok`);
  assert.equal(rows.lines[at('suspensions') + STATUS_ROW_LIMIT + 1], '  ... and 2 more');
  assert.equal(rows.lines[at('approvals') + STATUS_ROW_LIMIT + 1], '  ... and 3 more');
  assert.equal(rows.lines.length, 3 + 2 * (STATUS_ROW_LIMIT + 2) + NO_HOLDS.length + NO_PAYMENTS.length + 1, 'guard, kill, lock, two full sections, each with its count, no payment, and the wallet');

  const lockPath = join(dataDirectory, SELLER_STATE_LOCK_FILE);
  writeFileSync(lockPath, 'x'.repeat(REPORT_FILE_MAX_BYTES + 1));
  assert.ok((await status(dataDirectory)).lines.includes('lock: incomplete{report_limit_exceeded}'));
  rmSync(lockPath);

  for (let index = STATUS_ROW_LIMIT + 3; index <= REPORT_DIRECTORY_MAX_ENTRIES; index += 1) writeFileSync(join(pendingAsks(dataDirectory), askName()), '{}');
  for (let index = STATUS_ROW_LIMIT + 2; index <= REPORT_DIRECTORY_MAX_ENTRIES; index += 1) {
    mkdirSync(join(suspensionsRoot(dataDirectory), createHash('sha256').update(`TEST-empty-lane-${index}`).digest('hex')), { mode: 0o700 });
  }
  const over = await status(dataDirectory);
  assert.deepEqual(over.lines, ['guard: on', 'kill: absent', 'suspensions: incomplete{report_limit_exceeded}', 'lock: absent', 'approvals: incomplete{report_limit_exceeded}', ...NO_HOLDS, ...NO_PAYMENTS, NO_WALLET]);

  assert(PROCESS_NAMESPACE?.boot && PROCESS_NAMESPACE.start, 'TEST requires Linux boot identity');
  const leaseId = randomUUID(), lease = leaseFile(dataDirectory, leaseId);
  writeFileSync(lockPath, lockRecord({ process: leaseId }));
  mkdirSync(join(lease, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(lease, Buffer.alloc(HOLDER_LEASE_PROBE_MAX_BYTES + 1), { mode: 0o600 });
  const unbounded = new RegExp(`^lock: doubt host=\\S+ pid=${process.pid} age=\\d+s liveness=lease-unbounded$`);
  const sqliteBefore = spy.sqliteOpens().length;
  assert.match((await status(dataDirectory)).lines[3], unbounded);
  truncateSync(lease, 0);
  writeFileSync(`${lease}-wal`, 'w', { mode: 0o600 });
  const tree = snapshotTree(parent);
  assert.match((await status(dataDirectory)).lines[3], unbounded);
  assert.deepEqual(snapshotTree(parent), tree, 'the side file is left as it was');
  assert.equal(readFileSync(`${lease}-wal`, 'utf8'), 'w');
  assert.equal(spy.sqliteOpens().length, sqliteBefore, 'the lease over its bound or with a side file was never opened');

  spy.restore();
  const statusReads = spy.reads.filter((read) => read.requested !== undefined);
  assert.ok(statusReads.length > 0, 'the spy saw the handle reads');
  assert.deepEqual(spy.reads.filter((read) => read.read > REPORT_FILE_MAX_BYTES + 1), [], 'no read passed the file bound');
  assert.deepEqual(spy.listings.filter((listing) => listing.entries > REPORT_DIRECTORY_MAX_ENTRIES + 1), [], 'no listing passed the directory bound');
  assert.ok(spy.listings.some((listing) => listing.entries === REPORT_DIRECTORY_MAX_ENTRIES + 1), 'the listing stopped one past the bound');
});

test('status output contains no secret and no key material', async (t) => {
  const { parent, dataDirectory } = await seller(t);
  assert.ok(loaderSpy.calls.length > 0, 'init loaded the key through the spied loader');
  const holder = await holdSellerStateLock(t, dataDirectory);
  await holder.stop();
  loaderSpy.reset();
  const { run, spy } = await readOnlyStatus(t, parent, dataDirectory);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(loaderSpy.calls, [], 'the secret loader was never called');
  assert.deepEqual(spy.opens.filter((open) => open.path.endsWith(SELLER_KEY_FILE)), [], 'the key file was never opened');
  const config = JSON.parse(readFileSync(join(dataDirectory, SELLER_CONFIG_FILE), 'utf8'));
  const secrets = [readFileSync(join(dataDirectory, SELLER_KEY_FILE), 'utf8').trim(), mnemonicFor(3), config.dataDirectory, config.keyPath, config.format];
  for (const secret of secrets) assert.equal(`${run.stdout}${run.stderr}`.includes(secret), false, 'nothing from seller.json or the key is printed');

  writeFileSync(join(dataDirectory, SELLER_STATE_LOCK_FILE), JSON.stringify({ format: LOCK_FORMAT, host: 'TEST-host\nlisting: confirmed\u001b[2J\u009b', process: randomUUID(),
    pid: 4242, namespace: null, acquiredAt: 0 }));
  const hostile = await status(dataDirectory);
  assert.equal(hostile.lines.length, FRESH.length, 'the stored host forged no line');
  assert.match(hostile.lines[4], /^lock: doubt host="TEST-host\\nlisting: confirmed\\u001b\[2J\\u009b" pid=4242 age=\d+s liveness=other-host$/);
  const controls = [...hostile.stdout].filter((character) => character !== '\n' && (character < ' ' || (character >= '\u007f' && character <= '\u009f')));
  assert.deepEqual(controls, [], 'no raw control character is printed');
});

test('status refuses an oversized, symbolically linked or non-regular seller.json through the bounded reader, reading at most CONFIG_MAX_BYTES + 1 bytes, following no link and creating nothing', async (t) => {
  const { parent, dataDirectory } = await seller(t);
  const configPath = join(dataDirectory, SELLER_CONFIG_FILE), copy = join(parent, 'seller-copy.json');
  writeFileSync(copy, readFileSync(configPath));
  const refusedWith = async (stderr) => {
    const before = snapshotTree(parent), spy = installStatusReadSpy();
    t.after(spy.restore);
    let run;
    try { run = await status(dataDirectory); } finally { spy.restore(); }
    assert.deepEqual({ status: run.status, stdout: run.stdout, stderr: run.stderr }, { status: 1, stdout: '', stderr });
    assert.deepEqual(snapshotTree(parent), before);
    return spy;
  };
  writeFileSync(configPath, `{"padding":"${'x'.repeat(4 * CONFIG_MAX_BYTES)}"}`);
  const oversized = await refusedWith('{"code":"seller_config_invalid","field":"$"}\n');
  const [open] = oversized.opens.filter((entry) => entry.path === configPath);
  assert.equal(open.flags & (fsp.constants.O_NOFOLLOW | fsp.constants.O_NONBLOCK), fsp.constants.O_NOFOLLOW | fsp.constants.O_NONBLOCK);
  assert.deepEqual(oversized.reads.filter((read) => read.read > CONFIG_MAX_BYTES + 1), []);

  rmSync(configPath);
  symlinkSync(copy, configPath);
  const linked = await refusedWith('{"code":"seller_data_directory_unavailable","reason":"ELOOP"}\n');
  assert.deepEqual(linked.opens.filter((entry) => entry.path === copy), [], 'the link target was never opened');

  rmSync(configPath);
  mkdirSync(configPath, { mode: 0o700 });
  await refusedWith('{"code":"seller_config_invalid","field":"$"}\n');
});

test('a file read that returns fewer bytes than asked is read to its end, and a prefix of a longer lock or approval file never shows as a healthy section', async (t) => {
  const { dataDirectory } = await seller(t);
  const lockPath = join(dataDirectory, SELLER_STATE_LOCK_FILE);
  writeFileSync(lockPath, JSON.stringify({ format: LOCK_FORMAT, host: 'TEST-other-host', process: randomUUID(), pid: 4242, namespace: null, acquiredAt: 0 }));
  mkdirSync(pendingAsks(dataDirectory), { recursive: true, mode: 0o700 });
  const ask = join(pendingAsks(dataDirectory), askName()), text = JSON.stringify({ request: 'TEST request', padding: 'y'.repeat(100) });
  writeFileSync(ask, text);
  // Reads of the lock and the ask return at most SHORT_READ_BYTES; while `grow` names one of them, its first read appends a bound's worth.
  const shortened = new Set([lockPath, ask].map((path) => statSync(path).ino));
  const handle = await fsp.open(ask);
  const prototype = Object.getPrototypeOf(handle), read = prototype.read;
  await handle.close();
  let grow = null;
  t.mock.method(prototype, 'read', async function (buffer, offset, length, position) {
    if (!shortened.has((await this.stat()).ino)) return read.call(this, buffer, offset, length, position);
    const result = await read.call(this, buffer, offset, Math.min(length, SHORT_READ_BYTES), position);
    if (grow !== null) { await fsp.appendFile(grow, 'x'.repeat(REPORT_FILE_MAX_BYTES)); grow = null; }
    return result;
  });
  assert.match((await status(dataDirectory)).lines[4], /^lock: doubt host=TEST-other-host pid=4242 age=\d+s liveness=other-host$/, 'the whole record was read and classified');

  grow = lockPath;
  assert.equal((await status(dataDirectory)).lines[4], 'lock: incomplete{report_limit_exceeded}', 'a lock that grew past the bound while read is not classified');

  const whole = await readBoundedFile(ask);
  assert.deepEqual({ state: whole.state, text: whole.bytes.toString('utf8') }, { state: 'ok', text });
  grow = ask;
  assert.deepEqual(await readBoundedFile(ask), { state: 'incomplete', cause: 'report_limit_exceeded' });
});

test('status classifies a suspension lane file larger than the report file bound through the suspension store\'s own report', async (t) => {
  const { dataDirectory } = await seller(t);
  await suspend(dataDirectory, 'TEST-operation');
  const lane = join(suspensionsRoot(dataDirectory), createHash('sha256').update('TEST-operation').digest('hex'));
  const [record] = readdirSync(lane), saved = readFileSync(join(lane, record));
  const padded = (bytes) => writeFileSync(join(lane, record), Buffer.concat([saved, Buffer.alloc(bytes - saved.length, 0x20)]));

  // Over the report's file bound and within the store's own: the store reads the lane and finds the record invalid.
  padded(REPORT_FILE_MAX_BYTES + 1);
  assert.deepEqual((await status(dataDirectory)).lines.slice(2, 4), ['suspensions: unreadable{lane-invalid}', 'lock: absent']);

  // Over the store's own bound: the store refuses the lane by its own reader.
  padded(MAX_RECORD_BYTES + 1);
  assert.deepEqual((await status(dataDirectory)).lines.slice(2, 4), ['suspensions: unreadable{lane-invalid}', 'lock: absent']);
});

test('status shows the suspensions section unreadable, with no rows, when a suspension lane is corrupt or a foreign entry sits in the suspension root', async (t) => {
  const { dataDirectory } = await seller(t);
  await suspend(dataDirectory, 'TEST-operation');
  const control = await status(dataDirectory);
  assert.deepEqual(control.lines.slice(2, 5), ['suspensions: ok', suspensionRow('TEST-operation'), 'lock: absent']);

  const lane = join(suspensionsRoot(dataDirectory), createHash('sha256').update('TEST-operation').digest('hex'));
  const saved = new Map(readdirSync(lane).map((name) => [name, readFileSync(join(lane, name))]));
  for (const name of saved.keys()) writeFileSync(join(lane, name), 'not json');
  const corrupt = await status(dataDirectory);
  assert.deepEqual({ status: corrupt.status, lines: corrupt.lines.slice(2, 4) }, { status: 0, lines: ['suspensions: unreadable{lane-invalid}', 'lock: absent'] });

  for (const [name, bytes] of saved) writeFileSync(join(lane, name), bytes);
  writeFileSync(join(suspensionsRoot(dataDirectory), 'stray'), '');
  const foreign = await status(dataDirectory);
  assert.deepEqual({ status: foreign.status, lines: foreign.lines.slice(2, 4) }, { status: 0, lines: ['suspensions: unreadable{foreign-entry}', 'lock: absent'] });
  for (const run of [corrupt, foreign]) assert.equal(run.lines.includes('suspensions: ok'), false);
});

const paymentsDirectory = (dataDirectory) => join(dataDirectory, 'seller', PAYMENTS_TO_CHECK_DIRECTORY);
const jobIdAt = (index) => `01K${String(index).padStart(23, '0')}`;
const txHashAt = (index) => createHash('sha256').update(`TEST-transfer-${index}`).digest('hex');
test('status shows when the deployment record ends, and after it that paid orders are kept until the seller is updated and nobody pays again', async (t) => {
  const { dataDirectory } = await seller(t);
  const { payload } = JSON.parse(readFileSync(new URL('../vectors/testnet-records/deployment-record.json', import.meta.url), 'utf8'));
  const end = payload.observedAt + 30 * 86_400_000, ends = new Date(end).toISOString();
  let now = end;
  t.mock.method(Date, 'now', () => now);
  assert.deepEqual((await status(dataDirectory)).record, [`deployment-record: ok ends=${ends}`]);
  now = end + 1;
  const { status: code, record } = await status(dataDirectory);
  assert.deepEqual([code, record], [0, [`deployment-record: ended ends=${ends}`,
    "  Paid orders that are not delivered yet are kept and wait for this seller's update. Install the newer release and run start again. Buyers do not pay again."]]);
});

const paymentsOf = ({ lines }) => lines.slice(lines.findIndex((line) => line.startsWith('payments-to-check: ')), lines.findIndex((line) => line.startsWith('wallet: ')));

test('status lists the payments to check oldest first with their order, transfer, code and ages, and only reads them', async (t) => {
  const { parent, dataDirectory } = await seller(t);
  assert.deepEqual(paymentsOf(await status(dataDirectory)), ['payments-to-check: ok', '  none'], 'no directory is no payment');
  const directory = paymentsDirectory(dataDirectory), now = Date.now();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  assert.deepEqual(paymentsOf(await status(dataDirectory)), ['payments-to-check: ok', '  none'], 'an empty directory is no payment');
  t.mock.timers.enable({ apis: ['Date'], now });
  await recordPaymentToCheck({ directory, jobId: jobIdAt(1), txHash: txHashAt(1), at: now - 90_500 });
  await recordPaymentToCheck({ directory, jobId: jobIdAt(2), txHash: txHashAt(2), at: now - 7_200_500 });
  await recordPaymentToCheck({ directory, jobId: jobIdAt(2), txHash: txHashAt(2), at: now - 5_500 });
  const [name] = readdirSync(directory);
  writeFileSync(join(directory, `${name}.${process.pid}.${'0a'.repeat(6)}.tmp`), '{');
  const { run } = await readOnlyStatus(t, parent, dataDirectory);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(paymentsOf(run), ['payments-to-check: ok',
    `  order ${jobIdAt(2)} tx=${txHashAt(2)} code=demos-amount-unreadable first-seen=7200s last-seen=5s`,
    `  order ${jobIdAt(1)} tx=${txHashAt(1)} code=demos-amount-unreadable first-seen=90s last-seen=90s`]);
});

test('status shows at most STATUS_ROW_LIMIT payments to check with the count of the rest, marks an order at its limit, and is incomplete past the directory bound', async (t) => {
  const { dataDirectory } = await seller(t);
  const directory = paymentsDirectory(dataDirectory), now = Date.now();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (let index = 0; index <= PAYMENTS_PER_ORDER; index += 1) await recordPaymentToCheck({ directory, jobId: jobIdAt(0), txHash: txHashAt(index), at: now - 60_000 });
  for (let index = 1; index <= STATUS_ROW_LIMIT; index += 1) await recordPaymentToCheck({ directory, jobId: jobIdAt(index), txHash: txHashAt(100 + index), at: now });
  const rows = paymentsOf(await status(dataDirectory));
  assert.equal(rows.length, STATUS_ROW_LIMIT + 2);
  assert.equal(rows.at(-1), `  ... and ${PAYMENTS_PER_ORDER} more`);
  assert.equal(rows.filter((row) => row.startsWith(`  order ${jobIdAt(0)} `) && row.endsWith(' order-limit-reached')).length, PAYMENTS_PER_ORDER);
  assert.equal(rows.filter((row) => row.endsWith(' order-limit-reached')).length, PAYMENTS_PER_ORDER, 'no other order is at its limit');
  for (let index = readdirSync(directory).length; index <= REPORT_DIRECTORY_MAX_ENTRIES; index += 1) writeFileSync(join(directory, `${txHashAt(index)}.json`), '{}');
  assert.deepEqual(paymentsOf(await status(dataDirectory)), ['payments-to-check: incomplete{report_limit_exceeded}']);
});

test('status shows the payments section unreadable, with no rows, for a directory or a record it cannot read', async (t) => {
  const { dataDirectory } = await seller(t);
  const directory = paymentsDirectory(dataDirectory);
  mkdirSync(join(directory, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(directory, '');
  assert.deepEqual(paymentsOf(await status(dataDirectory)), ['payments-to-check: unreadable{not-directory}']);
  rmSync(directory);
  await recordPaymentToCheck({ directory, jobId: jobIdAt(1), txHash: txHashAt(1), at: Date.now() });
  const [name] = readdirSync(directory), saved = JSON.parse(readFileSync(join(directory, name), 'utf8'));
  const [payment] = saved.payments;
  const invalid = { 'not JSON': '{', 'another order': JSON.stringify({ ...saved, jobId: jobIdAt(2) }), 'no payment': JSON.stringify({ ...saved, payments: [] }),
    'another code': JSON.stringify({ ...saved, payments: [{ ...payment, code: 'demos-unavailable' }] }),
    'a hash with a line break': JSON.stringify({ ...saved, payments: [{ ...payment, txHash: `${payment.txHash}\n` }] }),
    'a last time before the first': JSON.stringify({ ...saved, payments: [{ ...payment, lastSeenAt: payment.firstSeenAt - 1 }] }),
    'one transfer twice': JSON.stringify({ ...saved, payments: [payment, payment] }), 'an unknown field': JSON.stringify({ ...saved, paid: true }) };
  for (const [label, text] of Object.entries(invalid)) {
    writeFileSync(join(directory, name), text);
    assert.deepEqual(paymentsOf(await status(dataDirectory)), ['payments-to-check: unreadable{record-invalid}'], label);
  }
  writeFileSync(join(directory, name), 'x'.repeat(REPORT_FILE_MAX_BYTES + 1));
  assert.deepEqual(paymentsOf(await status(dataDirectory)), ['payments-to-check: incomplete{report_limit_exceeded}']);
  rmSync(join(directory, name));
  writeFileSync(join(directory, 'stray'), '');
  assert.deepEqual(paymentsOf(await status(dataDirectory)), ['payments-to-check: unreadable{record-invalid}']);
});

const journalChildPath = fileURLToPath(new URL('./helpers/status-wallet-journal-child.mjs', import.meta.url));
const HELD_HASH = 'ab'.repeat(32), LANE_KEY = nativeWalletLaneKey({ network: 'TEST-network', chainIdentity: 'cd'.repeat(32) }, `0x${'1'.repeat(64)}`);
// The wallet's lane row over one storage write of `kind`, a seller artifact unless `own` is false.
const laneRow = (stage, { kind = 'Listing', own = true, ...changes } = {}) => [LANE_KEY, { stage, hash: HELD_HASH, nonce: 7,
  signedTransaction: { hash: HELD_HASH, content: { nonce: 7, data: ['storageProgram', { metadata: { artifactKind: kind, ...(own ? { artifactBinding: { version: '1' } } : {}) } }] } }, ...changes }];

/** A seller process that holds both wallet journals open over `rows`: `{ dataDirectory, end(signal), wallet() }`. */
async function journalHolder(t, rows) {
  const { dataDirectory } = await seller(t);
  const child = spawn(process.execPath, [journalChildPath, dataDirectory, JSON.stringify({ transport: [], artifacts: [], ...rows })], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('the journal child ended early'); })]);
  // Status over the journals: its wallet line, with nothing created, changed or left open. SQLite's own index file may be touched.
  const files = () => readdirSync(dataDirectory, { recursive: true }).sort().map((name) => (/\.sqlite(-wal)?$/.test(name) ? [name, readFileSync(join(dataDirectory, name), 'base64')] : [name]));
  const wallet = async () => {
    const before = files(), spy = installStatusReadSpy();
    let run;
    try { run = await status(dataDirectory); } finally { spy.restore(); }
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual([spy.changes, spy.opens.filter((open) => writesWith(open.flags)), spy.sqliteOpens().filter((open) => !open.readonly)], [[], [], []], 'nothing is opened to write');
    assert.deepEqual(files(), before, 'no file is created, removed or changed');
    const open = readdirSync('/proc/self/fd').flatMap((fd) => { try { return [readlinkSync(`/proc/self/fd/${fd}`)]; } catch { return []; } });
    assert.deepEqual(open.filter((path) => path.startsWith(dataDirectory)), [], 'no handle stays open');
    return run.lines.at(-1);
  };
  return { dataDirectory, wallet, end: (signal) => { child.kill(signal); return exited; } };
}

test('status names the write that holds the wallet and creates no file', { timeout: 120_000 }, async (t) => {
  const now = Date.now(), tries = { count: 3, lastAt: now - 5_400_500 }, recovery = [recoveryKeyOf(HELD_HASH), { reason: 'sent_again' }];
  const fresh = await seller(t);
  assert.equal((await status(fresh.dataDirectory)).lines.at(-1), 'wallet: closed', 'a seller that never started');
  t.mock.timers.enable({ apis: ['Date'], now });
  const held = (kind, rest) => `wallet: held write=${HELD_HASH} kind=${kind} number=7 ${rest}`;
  const states = [
    ['free', { transport: [laneRow('observed', { storageWriteTries: tries })] }, 'wallet: free'],
    ['no write yet', {}, 'wallet: free'],
    ['held, tried', { transport: [laneRow('broadcast-accepted', { storageWriteTries: tries })], artifacts: [recovery] }, held('Listing', 'tries=3 last-try=5400s reason=sent_again')],
    ['held, not tried yet', { transport: [laneRow('broadcast-answered', { storageWriteTries: { count: 0, lastAt: now } })] }, held('Listing', 'tries=0 last-try=0s reason=none')],
    ['held, without the mark', { transport: [laneRow('broadcast-accepted')], artifacts: [recovery] }, held('Listing', 'tries=unknown last-try=unknown reason=saved_before_resend_rule')],
    ['payment evidence', { transport: [laneRow('broadcast-accepted', { kind: 'SettlementEvidence', own: false })] }, held('SettlementEvidence', 'tries=unknown last-try=unknown reason=not_sent_again')],
    ['free, proven on-chain failed (nonce fence)', { transport: [laneRow('failed', { failure: { blockNumber: 42, nonceFence: 6 } })] }, 'wallet: free'],
    ['held, superseded by another transaction', { transport: [laneRow('failed', { failure: { blockNumber: 42, supersededByHash: 'cd'.repeat(32) } })] }, held('Listing', 'tries=unknown last-try=unknown reason=awaiting_chain_proof')],
    ['held, withheld at last check', { transport: [laneRow('failed', { failure: { withheld: true }, storageWriteTries: { count: 0, lastAt: now } })] }, held('Listing', 'tries=0 last-try=0s reason=withheld_before_send')],
    ['held, unproven failed stage', { transport: [laneRow('failed')] }, held('Listing', 'tries=unknown last-try=unknown reason=not_sent_again')],
    ['held, wallet row started before transport row', { artifacts: [['demo/wallet/lane', { stage: 'broadcast-started', hash: HELD_HASH, nonce: 7, signedTransaction: laneRow('broadcast-started')[1].signedTransaction }]] },
      held('Listing', 'tries=unknown last-try=unknown reason=stopped_before_send')],
    ['held, wallet row started after earlier observed transport row', { transport: [laneRow('observed', { hash: 'cd'.repeat(32), nonce: 6 })],
      artifacts: [['demo/wallet/lane', { stage: 'broadcast-started', hash: HELD_HASH, nonce: 7, signedTransaction: laneRow('broadcast-started')[1].signedTransaction }]] },
      held('Listing', 'tries=unknown last-try=unknown reason=stopped_before_send')],
  ];
  for (const [label, rows, line] of states) {
    const holder = await journalHolder(t, rows);
    assert.equal(await holder.wallet(), line, `${label}, while the seller runs`);
    await holder.end('SIGKILL');
    assert.equal(await holder.wallet(), line, `${label}, after the seller was killed`);
  }
  const heldRows = states[2][1], stopped = await journalHolder(t, heldRows);
  await stopped.end('SIGTERM');
  assert.equal(await stopped.wallet(), 'wallet: closed', 'after a clean stop');
  for (const journal of SELLER_ISSUANCE_JOURNALS.slice(0, 2)) {
    for (const suffix of ['-wal', '-shm']) {
      const killed = await journalHolder(t, heldRows);
      await killed.end('SIGKILL');
      rmSync(join(killed.dataDirectory, `${journal}${suffix}`));
      assert.equal(await killed.wallet(), 'wallet: closed', `${journal}${suffix} is missing`);
    }
  }
  const damaged = await journalHolder(t, { ...heldRows, damage: LANE_KEY });
  assert.equal(await damaged.wallet(), 'wallet: unreadable{journal-integrity}');
  await damaged.end('SIGKILL');
  assert.equal(await damaged.wallet(), 'wallet: unreadable{journal-integrity}');
});

test('the status spy records node:sqlite opens through ESM and require in order', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const spy = installStatusReadSpy();
  try {
    new DatabaseSync(':memory:').close();
    const sqlite = createRequire(import.meta.url)('node:sqlite');
    const db = new sqlite.DatabaseSync(':memory:', { readOnly: true });
    try { assert.ok(db instanceof DatabaseSync); } finally { db.close(); }
  } finally { spy.restore(); }
  assert.deepEqual(spy.sqliteOpens(), [
    { path: ':memory:', readonly: false },
    { path: ':memory:', readonly: true },
  ]);
});

test('the status spy counts a deferred database only when it opens', async () => {
  const spy = installStatusReadSpy();
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:', { open: false });
    assert.deepEqual(spy.sqliteOpens(), []);
    db.open();
    db.close();
    assert.deepEqual(spy.sqliteOpens(), [{ path: ':memory:', readonly: false }]);
  } finally { spy.restore(); }
});

test('the status spy excludes imports and database opens outside its window', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { DatabaseSync } = await import('node:sqlite');
  new DatabaseSync(':memory:').close();
  const spy = installStatusReadSpy();
  try {
    await import('node:sqlite');
    assert.deepEqual(spy.sqliteOpens(), []);
    new Database(':memory:').close();
  } finally { spy.restore(); }
  new DatabaseSync(':memory:').close();
  new Database(':memory:').close();
  spy.restore();
  assert.deepEqual(spy.sqliteOpens(), [{ path: ':memory:', readonly: false }]);
});

test('preloading count-database-opens with --import records static node:sqlite and better-sqlite3 opens', () => {
  const countOpensUrl = new URL('./helpers/count-database-opens.mjs', import.meta.url).href;
  const script = `
    import Database from 'better-sqlite3';
    import { createRequire } from 'node:module';
    import { DatabaseSync } from 'node:sqlite';
    import { databaseOpens } from ${JSON.stringify(countOpensUrl)};
    new DatabaseSync(':memory:').close();
    new DatabaseSync(':memory:', { readOnly: true }).close();
    const deferred = new DatabaseSync(':memory:', { open: false });
    const beforeDeferredOpen = databaseOpens.length;
    deferred.open();
    deferred.close();
    const { DatabaseSync: Required } = createRequire(import.meta.url)('node:sqlite');
    const fromRequire = new Required(':memory:', { readOnly: true });
    const sameConstructor = fromRequire instanceof DatabaseSync;
    fromRequire.close();
    new Database(':memory:').close();
    process.stdout.write(JSON.stringify({ beforeDeferredOpen, sameConstructor, opens: databaseOpens }));
  `;
  const child = spawnSync(process.execPath, [`--import=${countOpensUrl}`, '--input-type=module', '-e', script],
    { cwd: packageDirectory, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), {
    beforeDeferredOpen: 2,
    sameConstructor: true,
    opens: [
      { path: ':memory:', readonly: false },
      { path: ':memory:', readonly: true },
      { path: ':memory:', readonly: false },
      { path: ':memory:', readonly: true },
      { path: ':memory:', readonly: false },
    ],
  });
});

test('status lists held jobs from a read-only store and bounds the report', async (t) => {
  const { dataDirectory } = await seller(t);
  const { default: Database } = await import('better-sqlite3');
  const path = join(dataDirectory, 'transport', 'transport.sqlite');
  mkdirSync(join(dataDirectory, 'transport'), { mode: 0o700, recursive: true });
  const db = new Database(path);
  t.after(() => db.close());
  db.exec('CREATE TABLE kit_profile_holds (job TEXT PRIMARY KEY, held_at INTEGER NOT NULL)');
  const job = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  for (let i = 0; i <= STATUS_ROW_LIMIT; i++) db.prepare('INSERT INTO kit_profile_holds VALUES (?, ?)').run(i === 0 ? job : String(i).padStart(26, '0'), i);
  const { run, spy } = await readOnlyStatus(t, dataDirectory);
  assert.deepEqual(spy.sqliteOpens(), [{ path, readonly: true }]);
  const start = run.lines.indexOf('profile-holds: ok');
  assert.equal(run.lines[start + 1], '  ' + job + ' PROFILE-JOB-HELD');
  assert.equal(run.lines[start + STATUS_ROW_LIMIT + 1], '  ... and 1 more');
  db.prepare('INSERT INTO kit_profile_holds VALUES (?, ?)').run('bad', 1);
  assert.ok((await status(dataDirectory)).lines.includes('profile-holds: unreadable{record-invalid}'));
});
