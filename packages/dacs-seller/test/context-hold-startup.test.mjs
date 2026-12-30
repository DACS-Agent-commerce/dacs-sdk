import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { sha256Hex } from '@kynesyslabs/dacs';
import { world, JOBS } from './helpers/d5-http-fixture.mjs';
import { DACS_SELLER_HTTP_PATHS, wireOperationId } from '@kynesyslabs/dacs/wire';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { createSellerContextAdmission, releaseSellerContextHolds, parsePolicyLedger, withContextHolds, heldPolicyBudget } from '../src/devnet-demo/operator-approval.mjs';
import { acquireSellerStateLock } from '../src/devnet-demo/seller-state-lock.mjs';

const CONTEXT = 'dacs-node2-seller-context-admission/v1';
async function fixture(t) {
  const w = await world(t), input = await w.wire();
  const { request } = input, body = JSON.parse(input.text);
  const evidencePath = join(dirname(w.path), 'approval.jsonl');
  const config = { evidencePath, sellerApproval: { mode: 'policy', maxWriteTotalOs: '4', maxWritesPerHour: 2, maxTotalOsPerHour: '8' }, now: w.now };
  const effect = wireOperationId({ seller: request.seller, jobId: request.jobId, path: DACS_SELLER_HTTP_PATHS.context });
  const hold = { jobId: request.jobId, effect, writes: 2, hold: effect };
  const policy = createSellerContextAdmission(config);
  const rows = async () => parsePolicyLedger(await readFile(evidencePath, 'utf8')).rows;
  const restart = (extra = {}) => {
    const store = createSellerTransportStore({ path: w.path, now: w.now });
    t.after(() => store.close());
    return createSellerContextAdmission({ ...config, transportStore: store, ...extra });
  };
  return { ...w, request, body, config, policy, hold, rows, restart };
}
const nextHold = f => ({ ...f.hold, jobId: JOBS[1], effect: 'b'.repeat(64), hold: 'TEST next context' });
function journal(path) {
  const db = new Database(path, { readonly: true });
  try {
    return ['peer_effects', 'peer_context_admissions', 'kit_challenges'].map(table => {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(table);
      return exists ? db.prepare(`SELECT * FROM ${table}`).all() : [];
    });
  } finally { db.close(); }
}

for (const startup of [false, true]) test(`ready admission preserves reserve-before-release queue order, startup=${startup}`, async t => {
  const f = await fixture(t), policy = startup ? f.restart() : f.policy;
  await policy.ready;
  const reserved = policy.reserve(f.hold);
  const released = releaseSellerContextHolds({ evidencePath: f.config.evidencePath, sellerApproval: f.config.sellerApproval, jobId: f.hold.jobId, now: f.now });
  assert.equal(await reserved, null);
  assert.deepEqual(await released, [f.hold.hold]);
  assert.equal((await f.rows())[0].released, true);
});

test('startup releases orphan holds across jobs and exact arbitrary hold identities', async t => {
  const f = await fixture(t);
  f.config.sellerApproval.maxWritesPerHour = 10;
  f.config.sellerApproval.maxTotalOsPerHour = '40';
  const policy = createSellerContextAdmission(f.config), other = nextHold(f);
  await policy.reserve(f.hold); await policy.reserve(other);
  assert.deepEqual(await f.restart().ready, [f.hold.hold, other.hold]);
  assert((await f.rows()).every(row => row.released));
});

test('startup releases unused slots while retaining converted signed-write accounting and bytes', async t => {
  const f = await fixture(t);
  await f.policy.reserve(f.hold);
  const requestBytes = JSON.stringify({ content: { jobId: f.hold.jobId, artifactKind: 'CompositeVerificationRecord', debit: { totalOs: '4' } } });
  const signed = JSON.stringify({ format: 'dacs-node2-seller-policy-sign-authorization/v1', reservationId: '00000000-0000-4000-8000-000000000009',
    requestBytes, approvalHash: sha256Hex(requestBytes), totalOs: '4', recordedAt: f.now() });
  await appendFile(f.config.evidencePath, signed + '\n');
  const restarted = f.restart(); await restarted.ready;
  const budget = heldPolicyBudget(withContextHolds(await f.rows()), f.now());
  assert.equal(budget.writes, 1);
  assert.equal(await restarted.reserve(nextHold(f)), 'hourly-write-limit');
  assert.equal(await restarted.reserve({ ...nextHold(f), writes: 1 }), null);
  assert((await readFile(f.config.evidencePath, 'utf8')).includes(signed + '\n'));
});

test('startup repairs a torn release and retries the exact hold once', async t => {
  const f = await fixture(t); await f.policy.reserve(f.hold);
  await appendFile(f.config.evidencePath, `{"format":"${CONTEXT}","event":"release","holdId":`);
  assert.deepEqual(await f.restart().ready, [f.hold.hold]);
  assert.deepEqual(await f.restart().ready, []);
  assert.equal((await f.rows())[0].released, true);
});

test('startup preflights every hold and preserves the journal read error', async t => {
  const f = await fixture(t); await f.policy.reserve({ ...f.hold, writes: 1 });
  await f.policy.reserve({ ...nextHold(f), writes: 1 });
  const cause = new Error('TEST journal read failed'); let reads = 0;
  const restarted = f.restart({ transportStore: { contextHoldState() { if (++reads === 2) throw cause; return 'absent'; } } });
  await assert.rejects(restarted.ready, error => error === cause);
  assert.equal(reads, 2); assert((await f.rows()).every(row => !row.released));
});

test('startup rejects an unknown classification rather than assuming absence', async t => {
  const f = await fixture(t); await f.policy.reserve(f.hold);
  await assert.rejects(f.restart({ transportStore: { contextHoldState: () => undefined } }).ready, /context.*state/i);
  assert.equal((await f.rows())[0].released, false);
});

test('startup refuses a malformed ledger without changing its bytes', async t => {
  const f = await fixture(t); await f.policy.reserve(f.hold);
  await appendFile(f.config.evidencePath, 'TEST invalid ledger\n');
  const before = await readFile(f.config.evidencePath, 'utf8');
  await assert.rejects(f.restart().ready, error => error.code === 'seller_context_ledger_unreadable' && error.cause instanceof SyntaxError);
  assert.equal(await readFile(f.config.evidencePath, 'utf8'), before);
});

for (const time of [NaN, -1, 1]) test(`startup refuses invalid release clock ${time}`, async t => {
  const f = await fixture(t); await f.policy.reserve(f.hold);
  await assert.rejects(f.restart({ now: () => time }).ready, RangeError);
  assert.equal((await f.rows())[0].released, false);
});

test('startup checks every release timestamp before appending the first release', async t => {
  const f = await fixture(t); await f.policy.reserve({ ...f.hold, writes: 1 });
  const later = createSellerContextAdmission({ ...f.config, now: () => f.now() + 1 });
  await later.reserve({ ...nextHold(f), writes: 1 });
  await assert.rejects(f.restart().ready, RangeError);
  assert((await f.rows()).every(row => !row.released));
});

test('startup requires the transport classification capability', async t => {
  const f = await fixture(t);
  assert.throws(() => f.restart({ transportStore: {} }), TypeError);
});

test('transport classification refuses invalid hold job and effect identifiers', async t => {
  const f = await fixture(t);
  assert.throws(() => f.store.contextHoldState({ jobId: 'TEST invalid job', effect: f.hold.effect }), { code: 'peer_job_invalid' });
  assert.throws(() => f.store.contextHoldState({ jobId: f.hold.jobId, effect: 'TEST invalid effect' }), { code: 'peer_context_reconciliation_conflict' });
});

const classification = f => f.store.contextHoldState({ jobId: f.hold.jobId, effect: f.hold.effect });

const hasAdmissionsTable = path => {
  const db = new Database(path, { readonly: true });
  try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'peer_context_admissions'").get()); }
  finally { db.close(); }
};

test('transport classification reports absent when the store has no context admissions table', async t => {
  const f = await fixture(t);
  assert.equal(hasAdmissionsTable(f.path), false);
  assert.equal(classification(f), 'absent');
});

test('startup rejects under another policy writer lock', async t => {
  const f = await fixture(t); await f.policy.reserve(f.hold);
  const directory = f.config.evidencePath + '.policy-lock'; await mkdir(directory, { recursive: true, mode: 0o700 });
  const lock = await acquireSellerStateLock(directory);
  try { await assert.rejects(f.restart().ready, { code: 'seller_state_locked' }); }
  finally { lock.release(); }
  assert.equal((await f.rows())[0].released, false);
});

test('startup sync failure rejects admission and repeat startup syncs retained releases', async t => {
  const f = await fixture(t); await f.policy.reserve(f.hold);
  const original = fs.fsyncSync, inode = fs.statSync(f.config.evidencePath).ino, cause = new Error('TEST ledger sync failed');
  try {
    fs.fsyncSync = fd => { if (fs.fstatSync(fd).ino === inode) throw cause; return original(fd); }; syncBuiltinESMExports();
    const restarted = f.restart();
    await assert.rejects(restarted.ready, error => error === cause);
    await assert.rejects(restarted.reserve(nextHold(f)), error => error === cause);
  } finally { fs.fsyncSync = original; syncBuiltinESMExports(); }
  let synced = 0;
  try {
    fs.fsyncSync = fd => { if (fs.fstatSync(fd).ino === inode) synced++; return original(fd); }; syncBuiltinESMExports();
    assert.deepEqual(await f.restart().ready, []);
  } finally { fs.fsyncSync = original; syncBuiltinESMExports(); }
  assert(synced > 0); assert.equal((await f.rows())[0].released, true);
});

test('manual mode startup cleans holds from a prior policy run and opens no new hold', async t => {
  const f = await fixture(t); await f.policy.reserve(f.hold);
  const restarted = f.restart({ sellerApproval: { mode: 'manual' } });
  assert.deepEqual(await restarted.ready, [f.hold.hold]);
  assert.equal(await restarted.reserve(nextHold(f)), null);
  assert.equal((await f.rows()).length, 1);
});

test('startup with no ledger or context admissions leaves both stores unchanged', async t => {
  const f = await fixture(t), before = journal(f.path);
  assert.deepEqual(await f.restart().ready, []);
  assert.deepEqual(journal(f.path), before);
  await assert.rejects(readFile(f.config.evidencePath), { code: 'ENOENT' });
});

test('a fresh process reconciles persisted holds before admitting more work', async t => {
  const f = await fixture(t); await f.policy.reserve(f.hold);
  const configPath = join(dirname(f.path), 'startup.json');
  await writeFile(configPath, JSON.stringify({ ...f.config, now: f.now(), path: f.path, next: nextHold(f) }));
  const worker = spawnSync(process.execPath, [new URL('./helpers/context-hold-startup-worker.mjs', import.meta.url).pathname, configPath], { encoding: 'utf8', timeout: 30000 });
  assert.equal(worker.status, 0, worker.stderr);
  assert.deepEqual(JSON.parse(worker.stdout), { released: [f.hold.hold], admitted: null });
});
