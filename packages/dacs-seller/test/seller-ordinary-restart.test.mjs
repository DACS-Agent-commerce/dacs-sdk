import './helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { checkSellerStart } from '../src/dacs/seller-start.mjs';
import { createSellerDurableState } from '../src/dacs/seller-durable-state.mjs';
import { acquireSellerStateLock } from '../src/devnet-demo/seller-state-lock.mjs';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { JOB, NOW, seller } from './helpers/protocol-fixture.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

const second = '01M5YKPJG048H248H248H248H2';
const next = '01M5YKPJG0248H248H248H248H';
const listingPin = { listingId: 'test-order', version: 1, contentHash: sha256Hex('listing') };
const now = () => NOW;
const integritySigner = { claim: seller.claim, sign: seller.signBytes };

function stores(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-ordinary-start-')));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dir = join(root, 'seller'), path = join(root, 'transport/transport.sqlite');
  const state = () => createSellerDurableState({ dir, integritySigner, listingPin });
  function sql(work) {
    const db = new Database(path, { fileMustExist: true });
    try { return work(db); } finally { db.close(); }
  }
  function transport() {
    mkdirSync(join(root, 'transport'), { mode: 0o700 });
    const store = createSellerTransportStore({ path, now });
    try { store.bind({ seller: seller.claim, listingPin }); } finally { store.close(); }
  }
  async function restart() {
    const lock = await acquireSellerStateLock(root, { now });
    lock.release();
    return state();
  }
  return { root, state, transport, restart, sql };
}

async function save(db, session) {
  await db.withJob(session.jobId, () => db.saveSession(session));
  assert.deepEqual(db.loadSession(session.jobId), session);
}

test('ordinary seller stages reopen twice without a peer and the next purchase survives', async t => {
  const { state, restart } = stores(t);
  let db = await state();
  try {
    for (const stage of ['proposed', 'vetted', 'committed', 'settlement-indeterminate',
      'native-payment-evidence-held', 'native-payment-evidenced', 'delivery-ready', 'delivered', 'copies-exchanged']) {
      const session = { jobId: JOB, stage };
      await save(db, session);
      for (let i = 0; i < 2; i++) {
        db.close();
        db = await restart();
        assert.deepEqual(db.loadSession(JOB), session);
      }
    }
    await save(db, { jobId: next, stage: 'proposed' });
    db.close();
    db = await restart();
    assert.equal(db.loadSession(next).stage, 'proposed');
    assert.equal(db.loadSession(JOB).stage, 'copies-exchanged');
  } finally { db.close(); }
});

test('an ordinary signer reuses its completion after restart and signs once for the next job', async t => {
  const { state, restart } = stores(t);
  let db = await state(), calls = 0;
  async function sign(job) {
    const bytes = Buffer.from('TEST ' + job);
    return db.withJob(job, () => db.signOnce('signature:' + sha256Hex(bytes), bytes, input => {
      calls++;
      return seller.signBytes(input);
    }));
  }
  try {
    const first = await sign(JOB);
    assert.deepEqual(await sign(JOB), first);
    db.close();
    db = await restart();
    assert.deepEqual(await sign(JOB), first);
    assert.equal(calls, 1);
    const another = await sign(next);
    db.close();
    db = await restart();
    assert.deepEqual(await sign(next), another);
    assert.equal(calls, 2);
  } finally { db.close(); }
});

test('the first ordinary settlement keeps its job across a repeat, restart and the next purchase', async t => {
  const { state, restart } = stores(t);
  let db = await state();
  const first = sha256Hex('first'), another = sha256Hex('another');
  const claim = (jobId, id) => db.withJob(jobId, () => db.bindSettlement(id, jobId, { jobId, phaseIndex: 0 }));
  try {
    assert.equal(await claim(JOB, first), true);
    assert.equal(await claim(JOB, first), true);
    db.close();
    db = await restart();
    assert.equal(await claim(JOB, first), true);
    assert.equal(await claim(next, first), false);
    assert.equal(await claim(next, another), true);
    db.close();
    db = await restart();
    assert.equal(db.settlementJob(first), JOB);
    assert.equal(db.settlementJob(another), next);
  } finally { db.close(); }
});

test('damage to an ordinary session still fails authentication on the ordinary read', async t => {
  const { root, state, restart } = stores(t);
  const db = await state();
  try { await save(db, { jobId: JOB, stage: 'proposed' }); } finally { db.close(); }
  const store = new Database(join(root, 'seller/seller-state.sqlite'), { fileMustExist: true });
  try { store.prepare('UPDATE seller_jobs SET value = ? WHERE job = ?').run('{', JOB); } finally { store.close(); }
  const again = await restart();
  try { assert.throws(() => again.loadSession(JOB), { code: 'seller_state_corrupt' }); } finally { again.close(); }
});

test('a damaged ordinary profile is left to the ordinary reader at restart', async t => {
  const { state, restart, transport, sql } = stores(t);
  transport();
  const db = await state();
  try { await save(db, { jobId: JOB, stage: 'committed' }); } finally { db.close(); }
  const insert = profile => sql(store => store.prepare('INSERT OR REPLACE INTO kit_purchase_profiles VALUES (?, ?, ?)').run(JOB, profile, NOW));
  for (const text of [canonicalize(PUBLIC_PROFILE),'{"id":', '{"revision":"TP-1"}']) {
    insert(text);
    const again = await restart();
    try { assert.equal(again.loadSession(JOB).stage, 'committed'); } finally { again.close(); }
    assert.equal(sql(store => store.prepare('SELECT profile FROM kit_purchase_profiles WHERE job=?').pluck().get(JOB)), text);
  }
});

test('a different job cannot turn ordinary rows into two-sided work or hide an older order', async t => {
  const { root, state, transport, restart, sql } = stores(t);
  transport();
  const db = await state();
  try {
    await save(db, { jobId: JOB, stage: 'committed', nativeEvidenceWork: {} });
    await db.withJob(JOB, () => db.signOnce('signature:' + sha256Hex('ordinary'), Buffer.from('ordinary'), seller.signBytes));
    await save(db, { jobId: second, stage: 'proposed', buyerBundle: {} });
  } finally { db.close(); }
  const old = { ...FIXTURE_PROFILE, revision: 'TEST-previous' };
  const set = profile => sql(store => store.prepare('INSERT OR REPLACE INTO kit_purchase_profiles VALUES (?, ?, ?)').run(second, canonicalize(profile), NOW));
  const held = { code: 'previous_purchase_open' };
  const check = () => checkSellerStart(root);
  set({ revision: PHASE1_PROFILE_REVISION });
  assert.throws(check, held);
  set(old);
  for (let i = 0; i < 2; i++) {
    assert.throws(check, held);
    await assert.rejects(restart(), held);
  }
  sql(store => {
    store.prepare('INSERT INTO kit_slot_retirements (job, job_retired) VALUES (?, 1)').run(second);
    store.prepare('INSERT INTO kit_terminal_closures VALUES (?, ?, ?, ?)').run(second, 'aborted-by-self', NOW, 'cleanup');
  });
  check();
  set({ ...old, modules: null });
  assert.throws(check, held);
  set(old);
  sql(store => store.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(JOB, '{', NOW));
  check();
  const reopened = await restart();
  try {
    assert.equal(reopened.loadSession(JOB).stage, 'committed');
    await save(reopened, { jobId: next, stage: 'proposed' });
  } finally { reopened.close(); }
  const again = await restart();
  try { assert.equal(again.loadSession(next).stage, 'proposed'); } finally { again.close(); }
});
