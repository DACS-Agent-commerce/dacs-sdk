import './helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { assertPurchaseProfile, bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { JOB, NOW, seller } from './helpers/protocol-fixture.mjs';
import { authorityReader, FIXTURE_PROFILE, PUBLIC_PROFILE, TEST_CONNECTION } from './helpers/wire-authority-fixture.mjs';
import { phaseOneReader } from './helpers/phase-one-seller-reader.mjs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

// Two fixtures, one form each: a private order has the later revision with its module tuple, which this start keeps, and
// an ordinary order has the released five-field profile. TP-1 with a tuple is only ever refused here.
const TP1_WITH_TUPLE = Object.freeze({ ...FIXTURE_PROFILE, revision: 'TP-1' });
const { checkSellerStart } = await loadRecoveryStart();
const { createSellerDurableState } = await import('../src/dacs/seller-durable-state.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { acquireSellerStateLock } = await import('../src/devnet-demo/seller-state-lock.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { ORCHESTRATOR_MODE } = await import('./helpers/proposal-admission-fixture.mjs');

const ordinary = '01M5YKPJG048H248H248H248H2';
const next = '01M5YKPJG0248H248H248H248H';
const held = { code: 'PROFILE-JOB-HELD' };

function sql(path, work) {
  const db = new Database(path, { fileMustExist: true });
  try { return work(db); } finally { db.close(); }
}

function put(f, job, text) {
  sql(f.storePath, db => db.prepare('INSERT OR REPLACE INTO kit_purchase_profiles VALUES (?, ?, ?)').run(job, text, NOW));
}

const read = (f, job) => sql(join(f.dir, 'seller-state.sqlite'), db =>
  db.prepare('SELECT value FROM seller_jobs WHERE job=?').pluck().get(job));
const sessionOf = value => JSON.parse(value).payload.body.session;

async function privateOrder(t, committed) {
  const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE });
  f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 7 }) });
  const { agent } = await f.prepare();
  if (committed) assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  const bytes = read(f, JOB);
  assert.equal(Object.hasOwn(sessionOf(bytes), 'proofStart'), committed);
  await agent.close();
  return { f, bytes };
}

async function ordinaryOrder(t) {
  const f = await commitmentFixture(t, { vetMode: ORCHESTRATOR_MODE, recoveryProfile: PUBLIC_PROFILE });
  const agent = await f.open();
  const request = await f.proposal(agent, ordinary);
  const answer = await agent.receiveProposal(request);
  assert.equal(answer.disposition, 'complete');
  const bytes = read(f, ordinary);
  assert.equal(Object.hasOwn(sessionOf(bytes), 'twoSidedProfile'), false);
  assert.equal(Object.hasOwn(sessionOf(bytes), 'proofStart'), false);
  await agent.close();
  return { f, request, answer };
}

// Re-save through the actual integrity signer, including for a pre-upgrade proof-only session.
async function save(f, session) {
  const db = await createSellerDurableState({ dir: f.dir, listingPin: listingPin(f.listing),
    integritySigner: { claim: seller.claim, sign: seller.signBytes } });
  try { await db.withJob(session.jobId, () => db.saveSession(session)); }
  finally { db.close(); }
}

for (const committed of [false, true]) {
  test(`seller profile loss ${committed ? 'after' : 'before'} the first commitment`, async t => {
    const source = await privateOrder(t, committed);
    const session = sessionOf(source.bytes);
    const profile = canonicalize(RECOVERY_PROFILE);
    await t.test('the creation mark is covered by authentication', async () => {
      assert.ok(Object.hasOwn(session, 'twoSidedProfile'));
      const dbPath = join(source.f.dir, 'seller-state.sqlite');
      const changed = JSON.parse(source.bytes);
      changed.payload.body.session.twoSidedProfile = 'changed';
      const write = value => sql(dbPath, db => db.prepare('UPDATE seller_jobs SET value=? WHERE job=?').run(value, JOB));
      write(JSON.stringify(changed));
      try { assert.throws(() => checkSellerStart(dirname(source.f.dir)), { code: 'previous_purchase_open' }); }
      finally { write(source.bytes); }
    });

    for (const damage of ['older transport', 'deleted row', 'unreadable text', 'empty object', 'ordinary replacement']) {
      await t.test(damage, async t => {
        const { f, request, answer } = await ordinaryOrder(t);
        const root = dirname(f.dir), old = join(root, 'older.sqlite');
        f.store.close();
        copyFileSync(f.storePath, old);
        put(f, JOB, profile);
        await save(f, session);
        const original = read(f, JOB);
        assert.equal(checkSellerStart(root)?.size ?? 0, 0);
        if (damage === 'older transport') copyFileSync(old, f.storePath);
        if (damage === 'deleted row') sql(f.storePath, db => db.prepare('DELETE FROM kit_purchase_profiles WHERE job=?').run(JOB));
        if (damage === 'unreadable text') put(f, JOB, '{"id":');
        if (damage === 'empty object') put(f, JOB, '{}');
        if (damage === 'ordinary replacement') put(f, JOB, canonicalize(PUBLIC_PROFILE));
        f.reopenStore();
        for (let turn = 0; turn < 3; turn++) {
          assert.deepEqual(checkSellerStart(root), new Set([JOB]));
          const lock = await acquireSellerStateLock(root);
          try {
            const agent = await f.open();
            try {
              assert.throws(() => agent.durableSessionOf(JOB), held);
              await assert.rejects(agent.commit({ jobId: JOB }), held);
              assert.deepEqual(await agent.receiveProposal(request), answer);
              if (turn === 1) assert.equal((await agent.receiveProposal(await f.proposal(agent, next))).disposition, 'complete');
              if (turn === 2) assert.equal(agent.durableSessionOf(next).jobId, next);
            } finally { await agent.close(); }
          } finally { lock.release(); }
          assert.equal(read(f, JOB), original);
        }
        put(f, JOB, profile);
        assert.equal(checkSellerStart(root).size, 0);
        assert.equal(read(f, JOB), original);
      });
    }
    await t.test('only restoring the matching profile lets this same session resume', async () => {
      const { f } = source;
      if (committed) {
        const legacy = structuredClone(session);
        delete legacy.twoSidedProfile;
        await save(f, legacy);
      }
      put(f, JOB, canonicalize({ ...RECOVERY_PROFILE, chainIdentity: 'a'.repeat(64) }));
      assert.deepEqual(checkSellerStart(dirname(f.dir)), new Set([JOB]));
      put(f, JOB, '{}');
      for (let turn = 0; turn < 2; turn++) {
        const agent = await f.open();
        assert.throws(() => agent.stageOf(JOB), held);
        await agent.close();
      }
      put(f, JOB, profile);
      const again = await f.open();
      assert.equal(again.stageOf(JOB), session.stage);
      await again.close();
      await save(f, { ...session, twoSidedProfile: sha256Hex(profile) });
      assert.equal(checkSellerStart(dirname(f.dir)).size, 0);
      put(f, JOB, canonicalize({ ...RECOVERY_PROFILE, pinVersion: 'other' }));
      assert.deepEqual(checkSellerStart(dirname(f.dir)), new Set([JOB]));
      put(f, JOB, profile);
      assert.equal(checkSellerStart(dirname(f.dir)).size, 0);
    });
  });
}

test('an ordinary order without a saved profile starts again beside a held two-sided order', async t => {
  const { bytes } = await privateOrder(t, false);
  const { f, request, answer } = await ordinaryOrder(t);
  await save(f, sessionOf(bytes));
  sql(f.storePath, db => {
    db.prepare("INSERT OR IGNORE INTO peer_jobs (job, context) VALUES (?, '{}')").run(ordinary);
    db.prepare('DELETE FROM kit_purchase_profiles').run();
  });
  assert.deepEqual(checkSellerStart(dirname(f.dir)), new Set([JOB, ordinary]), 'the check names both');
  for (let turn = 0; turn < 2; turn++) {
    const agent = await f.open();
    try {
      assert.equal(agent.durableSessionOf(ordinary).jobId, ordinary);
      assert.deepEqual(await agent.receiveProposal(request), answer);
      assert.throws(() => agent.durableSessionOf(JOB), held);
    } finally { await agent.close(); }
  }
});

test('a start reads the whole store once under the lock and not again for ordinary orders', async t => {
  const { f } = await ordinaryOrder(t);
  const root = dirname(f.dir), checks = t.mock.method(Database.prototype, 'pragma');
  const count = () => checks.mock.calls.filter(call => call.arguments[0] === 'quick_check').length;
  const lock = await acquireSellerStateLock(root);
  try {
    assert.equal(count(), 2, 'the transport store and the seller state, once each');
    const agent = await f.open();
    try { assert.equal(agent.durableSessionOf(ordinary).jobId, ordinary); } finally { await agent.close(); }
    assert.equal(count(), 2);
  } finally { lock.release(); }
  put(f, JOB, canonicalize(TP1_WITH_TUPLE));
  await assert.rejects(acquireSellerStateLock(root), { code: 'previous_purchase_open' });
  put(f, JOB, canonicalize(PUBLIC_PROFILE));
  (await acquireSellerStateLock(root)).release();
});

test('the ordinary wire refuses an empty profile after startup, a marked order is held at startup', async t => {
  const { f } = await ordinaryOrder(t);
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: TEST_CONNECTION, readAuthority: authorityReader() });
  const check = () => checkSellerStart(dirname(f.dir));
  const readTuple = () => assertPurchaseProfile(f.store.purchaseProfile(ordinary), binding, 500);
  put(f, ordinary, '{}');
  assert.doesNotThrow(check);
  await assert.rejects(readTuple(), { code: 'tp1_purchase_profile_mismatch' });
  put(f, ordinary, canonicalize(PUBLIC_PROFILE));
  await readTuple();
  put(f, ordinary, canonicalize({ ...TP1_WITH_TUPLE, modules: {} }));
  assert.throws(check, { code: 'previous_purchase_open' });
});

test('the later reader leaves an ordinary order to its reader and refuses an open two-sided TP-1 order', async t => {
  const { f } = await ordinaryOrder(t);
  const later = await phaseOneReader('../../src/dacs/seller-start.mjs');
  const check = () => later.checkSellerStart(dirname(f.dir));
  assert.doesNotThrow(check);
  put(f, JOB, canonicalize(TP1_WITH_TUPLE));
  assert.throws(check, { code: 'previous_purchase_open' });
  put(f, JOB, canonicalize(PUBLIC_PROFILE));
  assert.doesNotThrow(check);
});

test('an ordinary start still takes the directory lock, a private start also checks journal holders', async t => {
  const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  const { f } = await ordinaryOrder(t);
  const root = dirname(f.dir), check = () => checkSellerStart(root);
  const journal = openDurableWalletJournal({ path: join(root, 'seller-artifacts.sqlite'), mode: 'create' });
  try {
    await journal.withWalletLock('TEST/listing', async () => {
      assert.doesNotThrow(check);
      const lock = await acquireSellerStateLock(root);
      try { await assert.rejects(acquireSellerStateLock(root), { code: 'seller_state_locked' }); }
      finally { lock.release(); }
      put(f, JOB, canonicalize(RECOVERY_PROFILE));
      assert.throws(check, { code: 'previous_purchase_open' });
    });
    assert.doesNotThrow(check);
    put(f, JOB, canonicalize(TP1_WITH_TUPLE));
    assert.throws(check, { code: 'previous_purchase_open' });
  } finally { journal.close(); }
});
