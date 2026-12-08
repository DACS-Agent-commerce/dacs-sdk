// `dacs-seller backup`: what it copies from a stopped seller, the private output and its completion marker, the refusals, and the
// order of its durability barriers. Rows that need a real seller run init, a real fixture start and a clean stop in this process
// (helpers/cli-start-run.mjs). Rows that inject a failure, watch the order of calls or kill the process at a chosen point run the
// repo bin in a child under the unshipped helpers/backup-hooks.mjs preload, which sees every file, SQLite and lock call the
// backup module makes.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { runStartOver } from './helpers/cli-start-run.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { createFsFencedSessionStore } from '@kynesyslabs/dacs';
import { completeWireEffect, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { journalStore, reserveEffect } from '../../../dist/wire/journal.js';

const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { FIXTURE_MNEMONIC } = await import('./helpers/seller-node-wallet-world.mjs');
const { identityDouble } = await import('./helpers/init-identity-fixture.mjs');
const { main, parseCliArguments } = await import('../src/cli/main.mjs');
const { runInit } = await import('../src/cli/init.mjs');
const { CONFIG_MAX_BYTES, SELLER_APPROVAL_LEDGER_FILE, SELLER_CONFIG_FILE, SELLER_KEY_FILE } = await import('../src/cli/config.mjs');
const { PARTY_VET_STORE_FILE } = await import('../src/cli/testnet-capabilities.mjs');
const { START_SOURCE_STORE_INVENTORY } = await import('../src/cli/start-source-stores.mjs');
const { classifyDataDirectoryEntry } = await import('../src/cli/backup-allowlist.mjs');
const { MAX_RECORDS_PER_LANE } = await import('../src/dacs/effect-history.mjs');
const { createOperationSuspensions } = await import('../src/dacs/operation-suspension.mjs');
const { createResumeProofLedger } = await import('../src/dacs/resume-proof-ledger.mjs');
const { acquireSellerStateLock, SELLER_STATE_LOCK_FILE } = await import('../src/devnet-demo/seller-state-lock.mjs');

const binPath = fileURLToPath(new URL('../bin/dacs-seller.mjs', import.meta.url));
const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
const hooksUrl = new URL('./helpers/backup-hooks.mjs', import.meta.url).href;
const CHILD_TIMEOUT_MS = 60_000;
const MANIFEST = 'MANIFEST.json';
const MANIFEST_FORMAT = 'dacs-seller-backup/v1';
const STATEMENT = 'recovery evidence only; no supported restore';
const MANIFEST_KEYS = ['format', 'statement', 'createdAt', 'files', 'absent', 'unclassified'];
const ISO_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const WAL_ROW = 'TEST row committed only in the WAL';
const LANE = 'TEST-lane';
const derive = (label) => createHash('sha256').update(String(label)).digest('hex');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const modeOf = (path) => lstatSync(path).mode & 0o777;
const sink = () => {
  const out = { text: '', once: () => out };
  out.write = (chunk, done) => { out.text += chunk; done?.(); return true; };
  return out;
};
const failed = (step, cause) => `{"code":"backup_failed","step":"${step}","cause":"${cause}"}\n`;
const uncertain = (step, cause) => `{"code":"backup_durability_uncertain","step":"${step}","cause":"${cause}"}\n`;
const outputInvalid = (reason) => `{"code":"backup_output_invalid","reason":"${reason}"}\n`;

/** Runs `dacs-seller` with `argv` through main in this process: `{ status, stdout, stderr }`. */
async function cli(argv) {
  const stdout = sink(), stderr = sink();
  const status = await main(argv, { stdout, stderr });
  return { status, stdout: stdout.text, stderr: stderr.text };
}
const backup = (dataDirectory, output) => cli(['backup', '--data-dir', dataDirectory, '--output', output]);

/** A private, canonical temporary directory, removed after `t`. */
function privateDirectory(t, label) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), `TEST-backup-${label}-`)));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** A data directory made by init: `{ parent, dataDirectory, output }`, `output` a new path beside it. */
async function initSeller(t) {
  const parent = privateDirectory(t, 'init');
  const dataDirectory = join(parent, 'seller');
  await runInit({ dataDirectory, identity: identityDouble(), stdout: sink() });
  return { parent, dataDirectory, output: join(parent, 'backup') };
}

// Leaves at `path` a WAL database whose one row is committed only in its WAL, as a stopped writer can: the pair of files is
// copied while the writer still has the row in its WAL.
function walOnlyDatabase(path) {
  const writerPath = `${dirname(path)}/TEST-writer.sqlite`;
  const writer = new Database(writerPath);
  writer.pragma('journal_mode = WAL');
  writer.pragma('wal_autocheckpoint = 0');
  writer.exec('CREATE TABLE rows (value TEXT)');
  writer.pragma('wal_checkpoint(TRUNCATE)');
  writer.prepare('INSERT INTO rows VALUES (?)').run(WAL_ROW);
  copyFileSync(writerPath, path);
  copyFileSync(`${writerPath}-wal`, `${path}-wal`);
  writer.close();
  rmSync(writerPath);
}

/** An init directory with a few stores: a WAL-only SQLite transport store, the approval ledger and one effect record. */
async function storesSeller(t) {
  const seller = await initSeller(t);
  const { dataDirectory } = seller;
  for (const directory of ['transport', 'effects', `effects/${LANE}`]) mkdirSync(join(dataDirectory, directory), { mode: 0o700 });
  walOnlyDatabase(join(dataDirectory, 'transport', 'transport.sqlite'));
  writeFileSync(join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE), '{"TEST":"ledger row"}\n', { mode: 0o600 });
  writeFileSync(join(dataDirectory, 'effects', LANE, '00000001.json'), '{"TEST":"effect"}', { mode: 0o600 });
  return seller;
}

/** Init, a real fixture start and a clean stop: the purchase world, with `output` a new path beside its data directory. */
async function stoppedWorld(t) {
  const world = await purchaseWorld(t);
  const run = await runStartOver(t, world);
  assert.deepEqual(await run.stop(), { error: null });
  return Object.assign(world, { output: join(dirname(world.dataDirectory), 'backup') });
}

// The rows of the copied SQLite database at `path`, read from a copy elsewhere so nothing is created in the snapshot.
function rowsOf(t, path) {
  const copy = join(privateDirectory(t, 'rows'), 'copy.sqlite');
  copyFileSync(path, copy);
  const database = new Database(copy, { readonly: true });
  try { return database.prepare('SELECT value FROM rows').all().map(({ value }) => value); } finally { database.close(); }
}

// Every entry under `directory`, relative and sorted, with `/` after a directory's name.
const treeOf = (directory) => readdirSync(directory, { recursive: true }).map((name) => (lstatSync(join(directory, name)).isDirectory() ? `${name}/` : name)).sort();

/**
 * Checks the snapshot at `output` as a reader would trust it: the manifest's exact shape, every listed file a 0600 regular file
 * whose length and SHA-256 match its bytes, and (with `source`) a plain file's bytes equal to its source. Returns the manifest.
 */
function readSnapshot(output, source) {
  assert.equal(modeOf(join(output, MANIFEST)), 0o600);
  const manifest = JSON.parse(readFileSync(join(output, MANIFEST), 'utf8'));
  assert.deepEqual(Object.keys(manifest), MANIFEST_KEYS);
  assert.deepEqual({ format: manifest.format, statement: manifest.statement }, { format: MANIFEST_FORMAT, statement: STATEMENT });
  assert.match(manifest.createdAt, ISO_MILLISECONDS);
  assert.equal(new Date(manifest.createdAt).toISOString(), manifest.createdAt);
  const paths = manifest.files.map(({ path }) => path);
  assert.deepEqual(paths, [...new Set(paths)].sort(), 'files are unique and sorted by path');
  assert.deepEqual(manifest.absent, [...manifest.absent].sort(), 'absent is sorted');
  assert.ok(Number.isSafeInteger(manifest.unclassified) && manifest.unclassified >= 0);
  for (const file of manifest.files) {
    assert.deepEqual(Object.keys(file), ['path', 'kind', 'bytes', 'sha256']);
    assert.ok(!file.path.split('/').includes('..') && !file.path.startsWith('/'), file.path);
    const path = join(output, file.path), bytes = readFileSync(path);
    assert.ok(lstatSync(path).isFile(), file.path);
    assert.equal(modeOf(path), 0o600, file.path);
    assert.deepEqual({ bytes: bytes.length, sha256: sha256(bytes) }, { bytes: file.bytes, sha256: file.sha256 }, file.path);
    if (file.kind === 'plain' && source !== undefined) assert.deepEqual(bytes, readFileSync(join(source, file.path)), file.path);
  }
  return manifest;
}

/** Checks that `output` holds exactly the manifest's files, MANIFEST.json and 0700 directories, and is itself 0700. */
function assertOnlyListed(output, manifest) {
  assert.equal(modeOf(output), 0o700);
  const tree = treeOf(output), directories = tree.filter((name) => name.endsWith('/'));
  assert.deepEqual(tree.filter((name) => !name.endsWith('/')), [MANIFEST, ...manifest.files.map(({ path }) => path)].sort());
  for (const directory of directories) assert.equal(modeOf(join(output, directory)), 0o700, directory);
  return directories;
}

/**
 * Starts the repo bin's `backup` of `dataDirectory` into `output` under the hook preload, with `plan`'s rules. Returns
 * `{ child, result }`; `result` resolves `{ code, signal, stdout, stderr, trace }` when it ends, `trace` the completed calls.
 */
function startBackupChild({ parent, dataDirectory, output }, plan = {}) {
  const trace = join(parent, `trace-${derive(Math.random()).slice(0, 8)}.jsonl`);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', hooksUrl, binPath, 'backup', '--data-dir', dataDirectory, '--output', output], { cwd: packageDirectory,
    env: { ...process.env, BACKUP_HOOKS_PLAN: JSON.stringify({ trace, ...plan }) }, stdio: ['ignore', 'pipe', 'pipe', 'pipe'], timeout: CHILD_TIMEOUT_MS });
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const result = new Promise((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr,
      trace: existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [] }));
  });
  return { child, result };
}
const runBackupChild = (seller, plan) => startBackupChild(seller, plan).result;
const successLine = (stdout) => JSON.parse(stdout.split('\n')[0]);
// The inventory rows a start creates and a backup neither copies, requires nor lists: the approval channel and the resume proof ledger.
const isLeftOut = (path) => path.startsWith('approvals/') || path.startsWith('resume-proofs/');

test('backup refuses while start holds the state lock', async (t) => {
  const world = await purchaseWorld(t);
  const run = await runStartOver(t, world);
  assert.ok(run.host, 'start listens');
  const output = join(dirname(world.dataDirectory), 'backup');
  assert.deepEqual(await backup(world.dataDirectory, output), { status: 1, stdout: '', stderr: '{"code":"seller_state_locked"}\n' });
  assert.equal(existsSync(output), false, 'no output is created');
  assert.deepEqual(await run.stop(), { error: null });
});

test('backup writes a new 0700 directory of 0600 files whose manifest hashes match the copied contents of the allowlisted stores', async (t) => {
  const world = await stoppedWorld(t);
  const { dataDirectory, output } = world;
  // Published records of the SDK wire journal and agreement store, and an operation suspension, written by their own writers.
  const journal = openWireRequestJournal(join(dataDirectory, 'wire-journal'));
  const jobId = `0${derive('job').slice(0, 25).toUpperCase()}`;
  const effect = reserveEffect(journalStore(journal), { key: derive('key'), seller: `did:demos:agent:${derive('seller')}`, jobId,
    path: '/dacs/v1/agreements/proposals', binding: derive('binding'), requestHash: derive('request') });
  completeWireEffect(journal, effect, { status: 200, text: '{}' });
  const agreements = await createFsFencedSessionStore({ dir: join(dataDirectory, 'seller', 'sdk-agreements') });
  const binding = { authorizationHash: 'a'.repeat(64), fulfilmentId: 'b'.repeat(64), handoffBindingHash: 'c'.repeat(64), agreementHash: 'd'.repeat(64),
    paymentEvidenceHash: 'e'.repeat(64), settlementId: `demos:${'a'.repeat(64)}`, paymentPhaseIndex: 0, deliveryPhaseIndex: 1 };
  await agreements.create({ jobId, agreementHash: binding.agreementHash, now: 0 });
  const lease = await agreements.acquireLease({ jobId, owner: 'TEST-worker', ttlMs: 100, sellerPhaseIndex: 1, now: 0 });
  assert.equal((await agreements.bindSessionAuthorization({ jobId, binding, leaseToken: lease.lease, now: 1 })).ok, true);
  await createOperationSuspensions({ dataDirectory, now: Date.now }).suspend({ operationId: 'TEST-operation', cause: 'seller_stopped', boundary: 'EB2' });
  const records = (directory) => readdirSync(join(dataDirectory, directory)).filter((name) => !name.startsWith('.') && !name.startsWith('tmp-')).map((name) => `${directory}/${name}`);
  const wireRecords = records('wire-journal'), agreementRecords = ['sessions', 'hashes', 'settlements'].flatMap((kind) => records(`seller/sdk-agreements/${kind}`));
  const suspensionRecords = records(`effects/suspensions/${derive('TEST-operation')}`);
  assert.equal(wireRecords.length, 4, 'one key, attempt, attempt end and done record');
  assert.equal(agreementRecords.length, 3, 'one session, hash and settlement record');
  assert.equal(suspensionRecords.length, 1);

  const run = await backup(dataDirectory, output);
  assert.equal(run.status, 0, run.stderr);
  const manifest = readSnapshot(output, dataDirectory);
  assert.deepEqual(run.stdout, `${JSON.stringify({ format: MANIFEST_FORMAT, manifest: MANIFEST, files: manifest.files.length, unclassified: 0 })}\n`);
  assert.equal(manifest.unclassified, 0, 'every entry a real start leaves is a store or a named exclusion');
  const kinds = Object.fromEntries(manifest.files.map(({ path, kind }) => [path, kind]));
  for (const path of [...wireRecords, ...agreementRecords, ...suspensionRecords, SELLER_CONFIG_FILE, 'kit-format.json']) assert.equal(kinds[path], 'plain', path);
  for (const path of ['node2-transport.sqlite', 'seller-artifacts.sqlite', 'seller-payment-evidence.sqlite', PARTY_VET_STORE_FILE, 'transport/transport.sqlite',
    'seller/seller-state.sqlite']) assert.equal(kinds[path], 'sqlite', path);
  assert.ok(existsSync(join(dataDirectory, PARTY_VET_STORE_FILE)), 'the party Vet store the start opened is the one copied');
  assert.deepEqual(manifest.absent.includes(SELLER_APPROVAL_LEDGER_FILE), !existsSync(join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE)));
  const directories = assertOnlyListed(output, manifest);
  for (const directory of ['seller/', 'seller/sdk-agreements/', 'seller/sdk-agreements/sessions/', 'transport/', 'wire-journal/', 'effects/', 'effects/suspensions/',
    `effects/suspensions/${derive('TEST-operation')}/`]) assert.ok(directories.includes(directory), directory);
  // Every exact store of the inventory is classified with its row's kind and requirement, and is copied or listed absent.
  for (const { path, kind, requirement } of START_SOURCE_STORE_INVENTORY.filter((row) => !/[<{]/.test(row.path) && !isLeftOut(row.path))) {
    assert.deepEqual(classifyDataDirectoryEntry(path), { disposition: 'copy', kind, requirement }, path);
    assert.ok(manifest.absent.includes(path) || (kind === 'directory' ? directories.includes(path) : kinds[path] === kind), path);
  }
  // The approval channel is a store a start creates, and a backup neither copies, requires nor lists it.
  assert.ok(existsSync(join(dataDirectory, 'approvals', 'pending')), 'the start made the approval channel');
  assert.deepEqual([...directories, ...manifest.absent, ...manifest.files.map(({ path }) => path)].filter((path) => path.startsWith('approvals')), []);
  assert.equal(existsSync(join(output, 'approvals')), false);
  assert.equal(existsSync(join(dataDirectory, SELLER_STATE_LOCK_FILE)), false, 'the lock is released');

  writeFileSync(join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE), '{"TEST":"approval row"}\n', { mode: 0o600 });
  const second = join(dirname(dataDirectory), 'backup-with-ledger');
  assert.equal((await backup(dataDirectory, second)).status, 0);
  const withLedger = readSnapshot(second, dataDirectory);
  assert.ok(withLedger.files.some(({ path, kind }) => path === SELLER_APPROVAL_LEDGER_FILE && kind === 'plain'));
  assert.ok(!withLedger.absent.includes(SELLER_APPROVAL_LEDGER_FILE));
});

test('backup never copies the key file, its temporary copies or any file outside the allowlist', async (t) => {
  const world = await stoppedWorld(t);
  const { dataDirectory } = world, parent = dirname(dataDirectory);
  const at = (...segments) => join(dataDirectory, ...segments);
  copyFileSync(at(SELLER_KEY_FILE), at(`${SELLER_KEY_FILE}.1.tmp`));
  copyFileSync(at(SELLER_KEY_FILE), at(`${SELLER_KEY_FILE}.123.abcdef.tmp`));
  writeFileSync(at('KILL'), '');
  writeFileSync(at('TEST-notes.txt'), 'TEST');
  mkdirSync(at('TEST-stray'));
  writeFileSync(at('TEST-stray', 'inner.json'), '{}');
  const excludedDirectories = ['evidence', 'seller-approvals.jsonl.policy-lock', 'seller/sdk-receipts/seller-receipts.lock', 'seller/sdk-receipts/seller-receipts.reclaim',
    'seller/sdk-receipts/seller-receipts.reclaim.123e4567-e89b-12d3-a456-426614174000.quarantine',
    'seller/sdk-receipts/seller-receipts.lock.123e4567-e89b-12d3-a456-426614174000.candidate'];
  for (const directory of excludedDirectories) {
    mkdirSync(at(directory), { recursive: true });
    writeFileSync(at(directory, 'TEST-record.json'), '{}');
  }
  // A start's approval channel directories are inventory rows, and are still never entered.
  mkdirSync(at('approvals', 'pending'), { recursive: true });
  writeFileSync(at('approvals', 'pending', 'TEST-ask.json'), '{}');
  // The SDK stores' lock directories, and the directory an interrupted party Vet store creation leaves, hold files a backup never reads.
  const lockDirectories = ['seller/sdk-agreements/locks', 'seller/sdk-fulfilment/locks'], interruptedStore = 'seller-party-vet.sqlite.init-TEST01';
  for (const directory of [...lockDirectories, interruptedStore]) {
    mkdirSync(at(directory), { recursive: true });
    writeFileSync(at(directory, 'TEST-record.json'), '{}');
  }
  const neverEntered = [...excludedDirectories, 'approvals', 'holders', 'seller/holders', ...lockDirectories, interruptedStore, 'TEST-stray'].map((directory) => at(directory));
  assert.ok(existsSync(at('holders')), 'the lock left its process leases');

  const run = await runBackupChild({ parent, dataDirectory, output: world.output });
  assert.deepEqual({ code: run.code, stderr: run.stderr }, { code: 0, stderr: '' });
  assert.equal(successLine(run.stdout).unclassified, 3, 'KILL, the unknown file and the unknown directory are counted once each; the interrupted store directory is not');
  const manifest = readSnapshot(world.output, dataDirectory);
  assertOnlyListed(world.output, manifest);
  const entered = run.trace.filter(({ op }) => op === 'opendir').map(({ path }) => path);
  for (const directory of neverEntered) assert.ok(!entered.some((path) => path === directory || path.startsWith(`${directory}/`)), `${directory} is never entered`);
  assert.ok(entered.includes(at('wire-journal')) && entered.includes(at('seller', 'sdk-agreements', 'sessions')), 'the nested stores are entered');
  assert.deepEqual(treeOf(world.output).filter((name) => name.startsWith(SELLER_KEY_FILE)), [], 'no key file or copy of it');
  for (const name of ['KILL', 'TEST-notes.txt', 'TEST-stray', 'approvals', 'holders', 'seller/holders', ...lockDirectories, interruptedStore, ...excludedDirectories]) {
    assert.equal(existsSync(join(world.output, name)), false, `${name} is not copied`);
  }
  const keyText = readFileSync(at(SELLER_KEY_FILE), 'utf8');
  for (const name of treeOf(world.output).filter((entry) => !entry.endsWith('/'))) {
    const text = readFileSync(join(world.output, name)).toString('latin1');
    assert.ok(!text.includes(FIXTURE_MNEMONIC) && !text.includes(keyText), `${name} holds no key material`);
  }
});

test('backup does not require or inspect the approval channel: a missing one and a link in its place both back up', async (t) => {
  const world = await stoppedWorld(t);
  const channel = join(world.dataDirectory, 'approvals');
  rmSync(channel, { recursive: true });
  const missing = await backup(world.dataDirectory, world.output);
  assert.equal(missing.status, 0, missing.stderr);
  assert.deepEqual(readSnapshot(world.output, world.dataDirectory).absent.filter((path) => path.startsWith('approvals')), []);

  symlinkSync(dirname(world.dataDirectory), channel);
  const linked = join(dirname(world.dataDirectory), 'backup-with-linked-channel');
  const run = await backup(world.dataDirectory, linked);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(existsSync(join(linked, 'approvals')), false);
});

test('backup never enters, copies, requires or lists the resume proof ledger: one holding a used proof and a missing one both back up', async (t) => {
  const world = await stoppedWorld(t);
  const ledger = join(world.dataDirectory, 'resume-proofs');
  assert.ok(existsSync(ledger), 'the start made the resume proof ledger');
  const T = 1_780_000_000_000;
  assert.equal(await createResumeProofLedger({ dataDirectory: world.dataDirectory }).claim(derive('TEST-proof'), T + 30_000, T), true);
  const leftOut = (manifest, directories) => [...directories, ...manifest.absent, ...manifest.files.map(({ path }) => path)].filter((path) => path.startsWith('resume-proofs'));

  const run = await runBackupChild({ parent: dirname(world.dataDirectory), dataDirectory: world.dataDirectory, output: world.output });
  assert.deepEqual({ code: run.code, stderr: run.stderr }, { code: 0, stderr: '' });
  assert.equal(successLine(run.stdout).unclassified, 0, 'the ledger is not counted as unknown');
  const manifest = readSnapshot(world.output, world.dataDirectory);
  assert.deepEqual(leftOut(manifest, assertOnlyListed(world.output, manifest)), []);
  assert.equal(existsSync(join(world.output, 'resume-proofs')), false);
  const entered = run.trace.filter(({ op }) => op === 'opendir').map(({ path }) => path);
  assert.ok(!entered.some((path) => path === ledger || path.startsWith(`${ledger}/`)), 'the ledger is never entered');

  rmSync(ledger, { recursive: true });
  const missing = join(dirname(world.dataDirectory), 'backup-without-ledger');
  const second = await backup(world.dataDirectory, missing);
  assert.equal(second.status, 0, second.stderr);
  const withoutLedger = readSnapshot(missing, world.dataDirectory);
  assert.deepEqual(leftOut(withoutLedger, assertOnlyListed(missing, withoutLedger)), []);
});

test('with the format marker present, a missing payment evidence store fails the backup before any output is created', async (t) => {
  const world = await stoppedWorld(t);
  rmSync(join(world.dataDirectory, 'seller-payment-evidence.sqlite'));
  assert.deepEqual(await backup(world.dataDirectory, world.output), { status: 1, stdout: '', stderr: failed('copy', 'required-store-missing') });
  assert.equal(existsSync(world.output), false);
  assert.equal(existsSync(join(world.dataDirectory, SELLER_STATE_LOCK_FILE)), false, 'the lock is released');
});

test('an init-only directory needs only seller.json and lists every other exact store as absent', async (t) => {
  const seller = await initSeller(t);
  const run = await backup(seller.dataDirectory, seller.output);
  assert.equal(run.status, 0, run.stderr);
  const manifest = readSnapshot(seller.output, seller.dataDirectory);
  assert.deepEqual(manifest.files.map(({ path, kind }) => [path, kind]), [[SELLER_CONFIG_FILE, 'plain']]);
  // The inventory's paths with no placeholder, a trailing `{a,b}` written out as one path per name.
  // The approval channel and the resume proof ledger are left out: a backup does not list them.
  const exact = START_SOURCE_STORE_INVENTORY.map(({ path }) => path).filter((path) => !path.includes('<') && !isLeftOut(path)).flatMap((path) => {
    const [base, names] = path.split(/[{}]/);
    return names === undefined ? [path] : names.split(',').map((name) => base + name);
  });
  assert.deepEqual(manifest.absent, exact.filter((path) => path !== SELLER_CONFIG_FILE).sort());
  assert.equal(manifest.unclassified, 0);
});

test('backup refuses a hard-linked, symbolic-linked or nonregular store and a linked traversed directory before publishing a manifest', async (t) => {
  const ledger = (seller) => join(seller.dataDirectory, SELLER_APPROVAL_LEDGER_FILE);
  const cases = {
    'a hard-linked ledger': (seller) => linkSync(ledger(seller), join(seller.parent, 'TEST-link')),
    'a symbolic-linked ledger': (seller) => { renameSync(ledger(seller), join(seller.parent, 'TEST-ledger')); symlinkSync(join(seller.parent, 'TEST-ledger'), ledger(seller)); },
    'a ledger that is a directory': (seller) => { rmSync(ledger(seller)); mkdirSync(ledger(seller)); },
    'a hard-linked SQLite store': (seller) => linkSync(join(seller.dataDirectory, 'transport', 'transport.sqlite'), join(seller.parent, 'TEST-link')),
    'an effects directory that is a link': (seller) => {
      renameSync(join(seller.dataDirectory, 'effects'), join(seller.parent, 'TEST-effects'));
      symlinkSync(join(seller.parent, 'TEST-effects'), join(seller.dataDirectory, 'effects'));
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const seller = await storesSeller(t);
      change(seller);
      assert.deepEqual(await backup(seller.dataDirectory, seller.output), { status: 1, stdout: '', stderr: failed('copy', 'source-invalid') });
      assert.equal(existsSync(join(seller.output, MANIFEST)), false);
    });
  }
});

test('backup refuses a source directory replaced or whose stored entries change while it is copied, and accepts a lease or empty SQLite side file created meanwhile', async (t) => {
  const lane = (seller, ...names) => join(seller.dataDirectory, 'effects', LANE, ...names);
  const cases = {
    'a replaced lane directory': [failed('copy', 'source-changed'), (seller) => [{ op: 'opendir', when: 'after', path: lane(seller), action: 'replace-directory',
      target: lane(seller), aside: join(seller.parent, 'TEST-moved-lane') }]],
    'a record added': [failed('copy', 'source-changed'), (seller) => [{ op: 'opendir', when: 'before', path: lane(seller), nth: 2, action: 'write', target: lane(seller, '00000002.json') }]],
    'a record removed': [failed('copy', 'source-changed'), (seller) => [{ op: 'opendir', when: 'before', path: lane(seller), nth: 2, action: 'remove', target: lane(seller, '00000001.json') }]],
    'a temporary record and a SQLite side file added': [null, (seller) => [
      { op: 'opendir', when: 'before', path: lane(seller), nth: 2, action: 'write', target: lane(seller, '00000002.json.123.abcdef123456.tmp') },
      { op: 'opendir', when: 'before', path: seller.dataDirectory, nth: 2, action: 'write', target: join(seller.dataDirectory, 'node2-transport.sqlite-wal') }]],
  };
  for (const [name, [refusal, rules]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const seller = await storesSeller(t);
      const run = await runBackupChild(seller, { rules: rules(seller) });
      if (refusal === null) {
        assert.deepEqual({ code: run.code, stderr: run.stderr }, { code: 0, stderr: '' });
        readSnapshot(seller.output, seller.dataDirectory);
      } else {
        assert.deepEqual({ code: run.code, stdout: run.stdout, stderr: run.stderr }, { code: 1, stdout: '', stderr: refusal });
        assert.equal(existsSync(join(seller.output, MANIFEST)), false);
      }
    });
  }
});

test('a Listing or lane directory named like a temporary or a SQLite side file is entered and its records are copied', async (t) => {
  const seller = await initSeller(t);
  const names = ['shop', 'shop.1.a.tmp', 'shop.sqlite-wal', 'shop.sqlite-shm', 'shop.sqlite-journal'];
  for (const name of names) {
    mkdirSync(join(seller.dataDirectory, 'listing', name), { recursive: true });
    writeFileSync(join(seller.dataDirectory, 'listing', name, '1-intent.json'), `{"id":"${name}"}`);
    mkdirSync(join(seller.dataDirectory, 'effects', name), { recursive: true });
    writeFileSync(join(seller.dataDirectory, 'effects', name, '00000001.json'), `{"lane":"${name}"}`);
  }
  const run = await backup(seller.dataDirectory, seller.output);
  assert.equal(run.status, 0, run.stderr);
  const manifest = readSnapshot(seller.output, seller.dataDirectory);
  const copied = manifest.files.map(({ path }) => path);
  for (const name of names) {
    assert.ok(copied.includes(`listing/${name}/1-intent.json`), `listing/${name}`);
    assert.ok(copied.includes(`effects/${name}/00000001.json`), `effects/${name}`);
  }
  assert.equal(manifest.unclassified, 0);
});

test('backup copies an effect lane of 1024 published records beside a crash-left temporary and refuses a lane of 1025', async (t) => {
  const seller = await storesSeller(t);
  const lane = join(seller.dataDirectory, 'effects', LANE);
  for (let seq = 2; seq <= MAX_RECORDS_PER_LANE; seq += 1) writeFileSync(join(lane, `${String(seq).padStart(8, '0')}.json`), '{}');
  writeFileSync(join(lane, `${String(MAX_RECORDS_PER_LANE + 1).padStart(8, '0')}.json.123.abcdef123456.tmp`), '{}');
  assert.equal((await backup(seller.dataDirectory, seller.output)).status, 0);
  const copied = readSnapshot(seller.output, seller.dataDirectory).files.filter(({ path }) => path.startsWith(`effects/${LANE}/`));
  assert.equal(copied.length, MAX_RECORDS_PER_LANE);
  writeFileSync(join(lane, `${String(MAX_RECORDS_PER_LANE + 1).padStart(8, '0')}.json`), '{}');
  const over = join(seller.parent, 'backup-over');
  assert.deepEqual(await backup(seller.dataDirectory, over), { status: 1, stdout: '', stderr: failed('copy', 'source-invalid') });
  assert.equal(existsSync(join(over, MANIFEST)), false);
});

test('the suspensions directory is not bounded like an effect lane: more suspended operations than a lane holds records are copied', async (t) => {
  const seller = await initSeller(t);
  const suspensions = createOperationSuspensions({ dataDirectory: seller.dataDirectory, now: Date.now });
  for (let index = 0; index <= MAX_RECORDS_PER_LANE; index += 1) await suspensions.suspend({ operationId: `TEST-operation-${index}`, cause: 'seller_stopped', boundary: 'EB2' });
  assert.equal(readdirSync(join(seller.dataDirectory, 'effects', 'suspensions')).length, MAX_RECORDS_PER_LANE + 1);
  const run = await backup(seller.dataDirectory, seller.output);
  assert.equal(run.status, 0, run.stderr);
  const copied = readSnapshot(seller.output, seller.dataDirectory).files.filter(({ path }) => path.startsWith('effects/suspensions/'));
  assert.equal(copied.length, MAX_RECORDS_PER_LANE + 1);
});

test('backup refuses an output path inside the data directory, an existing path, a relative path and a path whose parent is missing', async (t) => {
  const seller = await initSeller(t);
  const { parent, dataDirectory } = seller;
  mkdirSync(join(parent, 'TEST-existing'));
  writeFileSync(join(parent, 'TEST-file'), '');
  symlinkSync(join(parent, 'TEST-nowhere'), join(parent, 'TEST-dangling'));
  symlinkSync(dataDirectory, join(parent, 'TEST-alias'));
  const refusals = [
    [join(dataDirectory, 'backup'), 'inside-data-directory'], [dataDirectory, 'inside-data-directory'], [join(dataDirectory, 'effects', 'backup'), 'parent-missing'],
    [join(parent, 'TEST-existing'), 'exists'], [join(parent, 'TEST-file'), 'exists'], [join(parent, 'TEST-dangling'), 'exists'],
    ['backup', 'not-absolute'], [`${join(parent, 'backup')}\0`, 'not-absolute'], [`${join(parent, 'backup')}/`, 'not-absolute'],
    [join(parent, 'TEST-missing', 'backup'), 'parent-missing'], [join(parent, 'TEST-file', 'backup'), 'parent-missing'],
    [join(parent, 'TEST-alias', 'backup'), 'not-canonical-parent'], [`${parent}/./backup`, 'not-canonical-parent'], [`${parent}//backup`, 'not-canonical-parent'],
  ];
  const before = treeOf(parent);
  for (const [output, reason] of refusals) {
    assert.deepEqual(await backup(dataDirectory, output), { status: 1, stdout: '', stderr: outputInvalid(reason) }, output);
  }
  assert.deepEqual(treeOf(parent), before, 'no refused output is created');
  assert.equal(existsSync(join(dataDirectory, SELLER_STATE_LOCK_FILE)), false);

  // The option comes before or after the command, and its value is never an operand.
  assert.equal((await cli(['--output', seller.output, 'backup', '--data-dir', dataDirectory])).status, 0);
  const marker = readFileSync(join(seller.output, MANIFEST));
  assert.deepEqual(await backup(dataDirectory, seller.output), { status: 1, stdout: '', stderr: outputInvalid('exists') }, 'a retry over a snapshot refuses');
  assert.deepEqual(readFileSync(join(seller.output, MANIFEST)), marker, 'and leaves the first snapshot in place');
  assert.equal((await cli(['backup', '--data-dir', dataDirectory, '--output', join(parent, 'after')])).status, 0);
  assert.deepEqual(await parseCliArguments(['backup', '--output', '/TEST/out', '--data-dir', dataDirectory]), { command: 'backup', dataDirectory, output: '/TEST/out' });
  assert.deepEqual(await parseCliArguments(['status', '--data-dir', dataDirectory]), { command: 'status', dataDirectory });
  const usage = [['backup', '--data-dir', dataDirectory], ['backup', '--data-dir', dataDirectory, '--output'], ['backup', '--output', '--data-dir', dataDirectory],
    ['backup', '--data-dir', dataDirectory, '--output', join(parent, 'one'), '--output', join(parent, 'two')],
    ['status', '--data-dir', join(parent, 'TEST-missing', 'seller'), '--output', join(parent, 'three')],
    ['backup', 'TEST-operand', '--data-dir', dataDirectory, '--output', join(parent, 'four')]];
  for (const argv of usage) {
    const run = await cli(argv);
    assert.equal(run.status, 2, argv.join(' '));
    assert.match(run.stderr, /^(?:--output requires one path|unknown option|unexpected argument)\n/, argv.join(' '));
  }
  for (const name of ['one', 'two', 'three', 'four']) assert.equal(existsSync(join(parent, name)), false);
});

test('backup refuses an unbound, linked, nonregular or overbound seller config before taking the state lock', async (t) => {
  const configOf = (seller) => join(seller.dataDirectory, SELLER_CONFIG_FILE);
  const cases = {
    'a config bound to another directory': ['{"code":"seller_config_directory_mismatch","field":"dataDirectory"}\n', (seller) => {
      const config = JSON.parse(readFileSync(configOf(seller), 'utf8'));
      const other = join(seller.parent, 'other');
      writeFileSync(configOf(seller), JSON.stringify({ ...config, dataDirectory: other, keyPath: join(other, SELLER_KEY_FILE) }));
    }],
    'a linked config': ['{"code":"seller_data_directory_unavailable","reason":"ELOOP"}\n', (seller) => {
      renameSync(configOf(seller), join(seller.parent, 'TEST-config.json'));
      symlinkSync(join(seller.parent, 'TEST-config.json'), configOf(seller));
    }],
    'a config that is a directory': ['{"code":"seller_config_invalid","field":"$"}\n', (seller) => { rmSync(configOf(seller)); mkdirSync(configOf(seller)); }],
    'a config past its bound': ['{"code":"seller_config_invalid","field":"$"}\n', (seller) => writeFileSync(configOf(seller), ' '.repeat(CONFIG_MAX_BYTES + 1))],
    'no config': ['{"code":"seller_data_directory_unavailable","reason":"ENOENT"}\n', (seller) => unlinkSync(configOf(seller))],
  };
  for (const [name, [stderr, change]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const seller = await initSeller(t);
      change(seller);
      const before = treeOf(seller.parent);
      assert.deepEqual(await backup(seller.dataDirectory, seller.output), { status: 1, stdout: '', stderr });
      assert.deepEqual(treeOf(seller.parent), before, 'no lock, lease or output was made');
    });
  }
});

test('the backup states it is recovery evidence, and the CLI has no restore command', async (t) => {
  const seller = await initSeller(t);
  assert.equal((await backup(seller.dataDirectory, seller.output)).status, 0);
  assert.equal(readSnapshot(seller.output).statement, STATEMENT);
  const help = await cli(['--help']);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.split('\n').includes('  backup           copy the allowlisted stores to a new private directory (--output <absolute new dir>)'));
  assert.doesNotMatch(help.stdout, /restore/);
  const restore = await cli(['restore', '--data-dir', seller.dataDirectory]);
  assert.equal(restore.status, 2);
  assert.match(restore.stderr, /^unknown command\n/);
});

test('a row committed only in the WAL is present in the backup, and no checkpoint runs on the source, and the source main database file and any WAL that existed before the backup stay byte-equal; the backup may leave a newly created empty -wal and a created or rewritten -shm beside the source', async (t) => {
  const seller = await storesSeller(t);
  const store = join(seller.dataDirectory, 'transport', 'transport.sqlite');
  const plainWal = join(seller.dataDirectory, 'seller', 'seller-state.sqlite');
  mkdirSync(dirname(plainWal), { mode: 0o700 });
  const closed = new Database(plainWal);
  closed.pragma('journal_mode = WAL');
  closed.exec('CREATE TABLE rows (value TEXT)');
  closed.close();
  assert.equal(existsSync(`${plainWal}-wal`), false, 'a cleanly closed WAL database has no -wal file');
  const before = { main: readFileSync(store), wal: readFileSync(`${store}-wal`), plain: readFileSync(plainWal) };
  assert.ok(before.wal.length > 0);

  assert.equal((await backup(seller.dataDirectory, seller.output)).status, 0);
  assert.deepEqual(rowsOf(t, join(seller.output, 'transport', 'transport.sqlite')), [WAL_ROW]);
  assert.deepEqual({ main: readFileSync(store), wal: readFileSync(`${store}-wal`), plain: readFileSync(plainWal) }, before, 'no checkpoint changed a source byte');
  for (const database of [store, plainWal]) assert.equal(existsSync(`${database}-journal`), false, 'no rollback journal is created');
  assert.ok(!existsSync(`${plainWal}-wal`) || lstatSync(`${plainWal}-wal`).size === 0, 'a WAL the backup created is empty');
  assertOnlyListed(seller.output, readSnapshot(seller.output, seller.dataDirectory));
});

test('backup_close_failure_keeps_state_lock', async (t) => {
  const seller = await storesSeller(t);
  const release = join(seller.parent, 'TEST-release');
  const { child, result } = startBackupChild(seller, { pauseAtExit: release,
    rules: [{ op: 'sqlite-close', when: 'before', action: 'fail', code: 'SQLITE_BUSY' }] });
  await new Promise((resolve) => { child.stdio[3].once('data', resolve); });
  await assert.rejects(acquireSellerStateLock(seller.dataDirectory), { code: 'seller_state_locked', reason: 'held' }, 'the paused child still holds the lock');
  writeFileSync(release, '');
  const run = await result;
  assert.deepEqual({ code: run.code, stdout: run.stdout, stderr: run.stderr }, { code: 1, stdout: '', stderr: failed('sqlite-close', 'sqlite-error') });
  (await acquireSellerStateLock(seller.dataDirectory)).release();
});

describe('failures injected in a backup child', () => {
  test('an injected copy, SQLite backup, chmod, file or directory sync failure before the rename exits backup_failed with its step and cause and publishes no manifest; a failure in either final sync after the rename exits backup_durability_uncertain with its step and cause, never success, and leaves the published manifest and its valid files in place', async (t) => {
    const fail = (op, where, code, extra = {}) => ({ op, when: 'before', action: 'fail', code, ...where, ...extra });
    const before = {
      'an ordinary copy': [failed('copy', 'EIO'), () => fail('write', { suffix: `/backup/${SELLER_APPROVAL_LEDGER_FILE}` }, 'EIO')],
      'a SQLite backup': [failed('sqlite-backup', 'sqlite-error'), () => fail('sqlite-backup', { suffix: '/backup/transport/transport.sqlite' }, 'SQLITE_IOERR')],
      'a SQLite backup over a hot journal': [failed('sqlite-backup', 'sqlite-readonly-rollback'), () => fail('sqlite-backup', {}, 'SQLITE_READONLY_ROLLBACK')],
      'a file chmod': [failed('chmod', 'EPERM'), () => fail('fchmod', { suffix: `/backup/${SELLER_CONFIG_FILE}` }, 'EPERM')],
      'the output directory chmod': [failed('chmod', 'output-mode-invalid'), (seller) => fail('chmod', { path: seller.output }, 'EPERM')],
      'a subdirectory chmod': [failed('chmod', 'EPERM'), (seller) => fail('chmod', { path: join(seller.output, 'transport') }, 'EPERM')],
      'a subdirectory creation':[failed('mkdir', 'EACCES'), (seller) => fail('mkdir', { path: join(seller.output, 'transport') }, 'EACCES')],
      'a file sync': [failed('file-sync', 'EIO'), () => fail('sync', { suffix: `/backup/effects/${LANE}/00000001.json` }, 'EIO')],
      'a directory sync': [failed('dir-sync', 'EIO'), (seller) => fail('sync', { path: join(seller.output, 'effects') }, 'EIO')],
      'the manifest write': [failed('manifest', 'filesystem-error'), () => fail('writeFile', {}, 'ENOSPC')],
      'a rename that did not happen': [failed('rename', 'EIO'), () => fail('rename', {}, 'EIO')],
    };
    for (const [name, [stderr, rule]] of Object.entries(before)) {
      await t.test(name, async (t) => {
        const seller = await storesSeller(t);
        const run = await runBackupChild(seller, { rules: [rule(seller)] });
        assert.deepEqual({ code: run.code, stdout: run.stdout, stderr: run.stderr }, { code: 1, stdout: '', stderr });
        assert.equal(existsSync(join(seller.output, MANIFEST)), false, 'no manifest is published');
        assert.equal(existsSync(join(seller.dataDirectory, SELLER_STATE_LOCK_FILE)), false, 'the lock is released');
      });
    }
    const after = {
      'a rename that happened and then failed': [uncertain('rename', 'EIO'), () => ({ op: 'rename', when: 'after', action: 'fail', code: 'EIO' })],
      'the output directory sync after the rename': [uncertain('output-sync', 'EIO'), (seller) => fail('sync', { path: seller.output, afterOp: 'rename' }, 'EIO')],
      'the parent directory sync': [uncertain('parent-sync', 'EIO'), (seller) => fail('sync', { path: seller.parent }, 'EIO')],
      'the lock release': [uncertain('lock-release', 'EIO'), () => fail('lock-release', {}, 'EIO')],
      'the success line': [uncertain('response', 'filesystem-error'), () => fail('response', {}, 'EPIPE')],
    };
    for (const [name, [stderr, rule]] of Object.entries(after)) {
      await t.test(name, async (t) => {
        const seller = await storesSeller(t);
        const run = await runBackupChild(seller, { rules: [rule(seller)] });
        assert.deepEqual({ code: run.code, stdout: run.stdout, stderr: run.stderr }, { code: 1, stdout: '', stderr });
        const manifest = readSnapshot(seller.output, seller.dataDirectory);
        assertOnlyListed(seller.output, manifest);
        assert.deepEqual(rowsOf(t, join(seller.output, 'transport', 'transport.sqlite')), [WAL_ROW]);
      });
    }
  });
});

test('under umask 0277 and 0000 the output directory is exactly 0700 and every file exactly 0600', async (t) => {
  const world = await stoppedWorld(t);
  for (const umask of [0o277, 0o000]) {
    const output = join(dirname(world.dataDirectory), `backup-${umask.toString(8)}`);
    const run = await runBackupChild({ parent: dirname(world.dataDirectory), dataDirectory: world.dataDirectory, output }, { umask });
    assert.deepEqual({ code: run.code, stderr: run.stderr }, { code: 0, stderr: '' });
    const manifest = readSnapshot(output, world.dataDirectory);
    assert.ok(manifest.files.some(({ kind }) => kind === 'sqlite'), 'SQLite stores are copied into their pre-made private files');
    assertOnlyListed(output, manifest);
  }
});

describe('durability order of a backup child', () => {
  test("every output file and directory is synced before the manifest's temporary is renamed into place, and the output's parent is synced after it", async (t) => {
    const seller = await storesSeller(t);
    const run = await runBackupChild(seller);
    assert.equal(run.code, 0, run.stderr);
    const manifest = readSnapshot(seller.output, seller.dataDirectory);
    const directories = assertOnlyListed(seller.output, manifest).map((name) => join(seller.output, name.slice(0, -1)));
    const renamed = run.trace.findIndex(({ op, path }) => op === 'rename' && path === join(seller.output, MANIFEST));
    assert.ok(renamed > 0, 'the manifest is renamed into place');
    const syncs = (events) => events.filter(({ op }) => op === 'sync').map(({ path }) => path);
    const before = syncs(run.trace.slice(0, renamed));
    for (const file of manifest.files) assert.ok(before.includes(join(seller.output, file.path)), `${file.path} is synced first`);
    for (const directory of [...directories, seller.output]) assert.ok(before.includes(directory), `${directory} is synced first`);
    assert.ok(before.some((path) => path.startsWith(`${join(seller.output, MANIFEST)}.`) && path.endsWith('.tmp')), 'the manifest temporary is synced first');
    for (const directory of directories) assert.ok(before.indexOf(directory) < before.indexOf(dirname(directory)), `${directory} is synced before its parent`);
    assert.deepEqual(syncs(run.trace.slice(renamed + 1)), [seller.output, seller.parent], 'the output and then its parent are synced after');
    assert.ok(run.trace.findIndex(({ op }) => op === 'lock-release') > renamed, 'the lock is released after publication');
  });
});

describe('a backup child killed at each cut', () => {
  test('a process killed before the manifest rename leaves no MANIFEST.json; killed after the rename, after each final sync or before the success response, it leaves either no marker or a fully valid snapshot whose listed files, modes, contents and hashes (WAL-only rows included) match, and never a marker ahead of its data', async (t) => {
    const cuts = {
      'before the rename': [false, () => ({ op: 'rename', when: 'before' })],
      'after the rename': [true, () => ({ op: 'rename', when: 'after' })],
      'after the output directory sync': [true, (seller) => ({ op: 'sync', when: 'after', path: seller.output, afterOp: 'rename' })],
      'after the parent directory sync': [true, (seller) => ({ op: 'sync', when: 'after', path: seller.parent })],
      'before the success response': [true, () => ({ op: 'response', when: 'before' })],
    };
    for (const [name, [published, cut]] of Object.entries(cuts)) {
      await t.test(name, async (t) => {
        const seller = await storesSeller(t);
        const run = await runBackupChild(seller, { rules: [{ ...cut(seller), action: 'kill' }] });
        assert.deepEqual({ signal: run.signal, stdout: run.stdout }, { signal: 'SIGKILL', stdout: '' });
        assert.equal(existsSync(join(seller.output, MANIFEST)), published);
        if (!published) return;
        const manifest = readSnapshot(seller.output, seller.dataDirectory);
        assertOnlyListed(seller.output, manifest);
        assert.deepEqual(rowsOf(t, join(seller.output, 'transport', 'transport.sqlite')), [WAL_ROW]);
      });
    }
  });
});
