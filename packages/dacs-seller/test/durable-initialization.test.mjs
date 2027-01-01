import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createSellerDurableState, SellerRecoveryError } from '../src/dacs/seller-durable-state.mjs';
import { JOB, seller } from './helpers/protocol-fixture.mjs';

const directory = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'TEST-seller-init-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const config = dir => ({ dir, integritySigner: { claim: seller.claim, sign: seller.signBytes }, listingPin: { contentHash: 'a'.repeat(64) } });
function worker(t, dir, phase) {
  const child = fork(new URL('./helpers/durable-init-worker.mjs', import.meta.url), [dir, phase], { stdio: ['pipe', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const exit = once(child, 'exit');
  const ready = () => Promise.race([once(child, 'message'), exit.then(() => { throw new Error(stderr || 'TEST worker exited before publication'); })]);
  return { child, exit, ready, error: () => stderr };
}

test('an unretained application context survives close and reopen', async t => {
  const dir = await directory(t), first = await createSellerDurableState(config(dir));
  assert.equal(first.context(), null); first.close();
  const reopened = await createSellerDurableState(config(dir));
  try {
    assert.equal(reopened.context(), null);
    reopened.retainContext({ TEST: 'retained' });
    assert.deepEqual(reopened.context(), { TEST: 'retained' });
  } finally { reopened.close(); }
});

for (const phase of ['file', 'schema', 'publish', 'opened']) test(`first use recovers after a process dies at ${phase}`, async t => {
  const dir = await directory(t), run = worker(t, dir, phase);
  const [code, signal] = await run.exit;
  assert.equal(signal, 'SIGKILL', `exit ${code}: ${run.error()}`);
  const reopened = await createSellerDurableState(config(dir));
  try {
    assert.equal(reopened.context(), null);
    reopened.retainContext({ TEST: 'recovered' });
    await reopened.withJob(JOB, () => reopened.saveSession({ jobId: JOB, TEST: 'saved' }));
    assert.equal(reopened.loadSession(JOB).TEST, 'saved');
  } finally { reopened.close(); }
});

test('a failed first SDK-store open can be retried', async t => {
  const dir = await directory(t), run = worker(t, dir, 'sdk-failure');
  const [code, signal] = await run.exit;
  assert.equal(signal, null, run.error()); assert.equal(code, 0, run.error());
});

test('concurrent first initializers share one immutable application context', async t => {
  const dir = await directory(t), first = worker(t, dir, 'concurrent');
  assert.deepEqual((await first.ready())[0], { ready: true });
  const second = worker(t, dir, 'concurrent');
  assert.deepEqual((await second.ready())[0], { ready: true });
  // Both databases are initialized, but neither has published its final path.
  first.child.stdin.end('go');
  assert.deepEqual(await first.exit, [0, null], first.error());
  second.child.stdin.end('go');
  assert.deepEqual(await second.exit, [0, null], second.error());
  const reopened = await createSellerDurableState(config(dir));
  try {
    assert.deepEqual(reopened.context(), { TEST: 'shared' });
    assert.throws(() => reopened.retainContext({ TEST: 'replacement' }), e => e.code === 'seller_state_context_conflict');
    assert.deepEqual((await readdir(dir)).sort(), ['holders', 'sdk-agreements', 'sdk-receipts', 'seller-state.sqlite']);
  } finally { reopened.close(); }
});

test('a missing initial signed context in an empty established database still refuses', async t => {
  const dir = await directory(t), first = await createSellerDurableState(config(dir)); first.close();
  const db = new Database(join(dir, 'seller-state.sqlite'));
  try { db.exec("DELETE FROM seller_meta WHERE key='context'"); } finally { db.close(); }
  await assert.rejects(createSellerDurableState(config(dir)), e => e.code === 'seller_state_corrupt');
});

const recoveryError = (code, detail) => error => {
  assert.ok(error instanceof SellerRecoveryError, String(error?.stack));
  assert.equal(error.code, code);
  assert.match(error.message, detail);
  return true;
};

test('a directory without a database names the entries it holds, a few at a time and cut', async t => {
  const dir = await directory(t);
  await writeFile(join(dir, 'lost+found'), '');
  await assert.rejects(createSellerDurableState(config(dir)), recoveryError('seller_state_missing_database', /^seller_state_missing_database: .* holds "lost\+found"; restore the database/));
  for (const name of ['a'.repeat(200), 'line\nbreak', 'z1', 'z2']) await writeFile(join(dir, name), '');
  await assert.rejects(createSellerDurableState(config(dir)), recoveryError('seller_state_missing_database', /holds "a{64}", "line\\nbreak", "lost\+found" and 2 more;/));
  assert.equal((await readdir(dir)).includes('seller-state.sqlite'), false);
});

test('an entry whose first character alone is over the name limit is still counted by a placeholder', async t => {
  const dir = await directory(t);
  await writeFile(join(dir, `a${'\u0301'.repeat(70)}`), '');
  await assert.rejects(createSellerDurableState(config(dir)), recoveryError('seller_state_missing_database', /holds "\(name too long to show\)"; restore the database/));
});

test('an integrity signer may return its signature as a plain ArrayBuffer', async t => {
  const sign = bytes => new Uint8Array(seller.signBytes(bytes)).buffer;
  const state = await createSellerDurableState({ ...config(await directory(t)), integritySigner: { claim: seller.claim, sign } });
  state.close();
});

test('a path that is not the real path of its directory is refused with that reason', async t => {
  const dir = await directory(t), parent = await directory(t), link = join(parent, 'link');
  await symlink(dir, link);
  for (const path of [link, `${dir}/`, join(link, 'below')]) {
    await assert.rejects(createSellerDurableState(config(path)), recoveryError('seller_state_directory_unsafe', /dir must be the real path/));
  }
});

test('a Listing pin that is not a JSON object is refused before the directory is made', async t => {
  const parent = await directory(t), dir = join(parent, 'state'), cyclic = {}; cyclic.self = cyclic;
  for (const listingPin of [undefined, null, 'pin', ['pin'], cyclic, { contentHash: '\ud800' }]) {
    await assert.rejects(createSellerDurableState({ ...config(dir), listingPin }), error => recoveryError('seller_state_configuration_invalid', /^seller_state_configuration_invalid$/)(error) && error.cause instanceof Error);
  }
  assert.deepEqual(await readdir(parent), []);
});

test('an asynchronous integrity signer is refused by name, leaves no database, and its rejection ends nothing', async t => {
  for (const sign of [async bytes => seller.signBytes(bytes), async () => { throw new Error('TEST signer failed'); }, () => undefined]) {
    const dir = await directory(t);
    await assert.rejects(createSellerDurableState({ ...config(dir), integritySigner: { claim: seller.claim, sign } }), recoveryError('seller_state_signer_invalid', /signature bytes synchronously/));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await readdir(dir), []);
  }
});

test('a state file that is not SQLite is corrupt, keeps the cause and leaves no open connection', async t => {
  const dir = await directory(t), close = Database.prototype.close;
  let closed = 0;
  await writeFile(join(dir, 'seller-state.sqlite'), 'TEST not a database '.repeat(100), { mode: 0o600 });
  await assert.rejects(createSellerDurableState({ ...config(dir), twoSided: true }), { code: 'seller_state_corrupt' });
  Database.prototype.close = function () { closed += 1; return close.call(this); };
  try {
    await assert.rejects(createSellerDurableState({ ...config(dir), twoSided: false }), error => error.code === 'seller_state_corrupt' && error.cause?.code === 'SQLITE_NOTADB');
  } finally { Database.prototype.close = close; }
  assert.equal(closed, 1);
});

test('a failure SQLite rolls back itself keeps its own error, and the store stays usable', async t => {
  const dir = await directory(t), store = await createSellerDurableState(config(dir));
  const other = new Database(join(dir, 'seller-state.sqlite'));
  t.after(() => { other.close(); store.close(); });
  other.exec("CREATE TRIGGER TEST_rollback BEFORE INSERT ON seller_jobs BEGIN SELECT RAISE(ROLLBACK, 'TEST rolled back by SQLite'); END");
  const save = () => store.withJob(JOB, () => store.saveSession({ jobId: JOB, TEST: 'saved' }));
  await assert.rejects(save(), /TEST rolled back by SQLite/);
  other.exec('DROP TRIGGER TEST_rollback');
  await save();
  assert.equal(store.loadSession(JOB).TEST, 'saved');
});
