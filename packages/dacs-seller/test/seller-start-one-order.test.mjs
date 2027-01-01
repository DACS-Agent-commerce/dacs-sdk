// A saved record that this version cannot use holds its own order. The start names it and the seller goes on with the others.
import './helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, wireOperationId } from '@kynesyslabs/dacs/wire';
import { buyer, JOB, NOW, seller } from './helpers/protocol-fixture.mjs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

const { checkSellerStart, checkStoredOrders } = await loadRecoveryStart();
const { createSellerDurableState } = await import('../src/dacs/seller-durable-state.mjs');
const { createSellerTransportStore, sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');

const NEXT = JOB.slice(0, -1) + 'B', held = { code: 'PROFILE-JOB-HELD' };
const OTHER_VERSION = 'it was saved under another base or pin version';
const UNREADABLE = 'one of its saved records cannot be read';

function sql(path, work) {
  const db = new Database(path, { fileMustExist: true });
  try { return work(db); } finally { db.close(); }
}

async function world(t) {
  const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE });
  f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 7 }) });
  const { agent } = await f.prepare();
  await agent.close();
  const root = dirname(f.dir), statePath = join(f.dir, 'seller-state.sqlite');
  const state = work => sql(statePath, work);
  const session = () => JSON.parse(state(db => db.prepare('SELECT value FROM seller_jobs WHERE job = ?').pluck().get(JOB))).payload.body.session;
  const saveSession = async value => {
    const db = await createSellerDurableState({ dir: f.dir, listingPin: listingPin(f.listing), integritySigner: { claim: seller.claim, sign: seller.signBytes } });
    try { await db.withJob(JOB, () => db.saveSession(value)); } finally { db.close(); }
  };
  const saveProfile = profile => sql(f.storePath, db => db.prepare('INSERT OR REPLACE INTO kit_purchase_profiles VALUES (?, ?, ?)').run(JOB, canonicalize(profile), NOW));
  // The two-sided host's own store, with what it prints and which orders it still asks about when it counts.
  const hostStart = () => {
    f.store.close();
    const print = t.mock.method(process.stderr, 'write', () => true);
    let store;
    try { store = createSellerTransportStore({ path: f.storePath, now: () => NOW, buyerAdmission: { expected() {}, admitted() {} } }); }
    finally { print.mock.restore(); }
    try {
      const { db, countProfileHolds } = sellerStoreInternals(store), asked = [];
      countProfileHolds({}, { verify: ({ jobId }) => { asked.push(jobId); return { ok: true }; } }, seller.claim, {});
      return { asked, lines: print.mock.calls.map(({ arguments: [text] }) => String(text)).filter(text => text.startsWith('Seller ')),
        listed: db.prepare('SELECT job FROM kit_profile_holds').pluck().all() };
    } finally { store.close(); f.reopenStore(); }
  };
  const holdsOnlyThisOrder = async reason => {
    assert.deepEqual(checkSellerStart(root), new Set([JOB]));
    const start = hostStart();
    assert.equal(start.lines.length, 1);
    assert.ok(start.lines[0].startsWith(`Seller order "${JOB}" held: ${reason}. `), start.lines[0]);
    assert.deepEqual([start.listed, start.asked.includes(JOB)], [[JOB], false]);
    const before = state(db => db.prepare('SELECT value FROM seller_jobs WHERE job = ?').pluck().get(JOB));
    for (let turn = 0; turn < 2; turn++) {
      const agent = await f.open();
      try {
        assert.throws(() => agent.durableSessionOf(JOB), held);
        await assert.rejects(agent.commit({ jobId: JOB }), held);
        if (!turn) assert.equal((await agent.receiveProposal(await f.proposal(agent, NEXT))).disposition, 'complete');
        assert.equal(agent.durableSessionOf(NEXT).jobId, NEXT);
      } finally { await agent.close(); }
    }
    assert.equal(state(db => db.prepare('SELECT value FROM seller_jobs WHERE job = ?').pluck().get(JOB)), before);
  };
  return { f, root, state, session, saveSession, saveProfile, hostStart, holdsOnlyThisOrder };
}

for (const [name, change] of [['base', { base: 'a'.repeat(40) }], ['pin version', { pinVersion: 'TEST-other-pin' }]]) {
  for (const marked of [true, false]) {
    test(`an order saved under another ${name}, ${marked ? 'with' : 'without'} its mark, is held alone`, async t => {
      const w = await world(t), profile = { ...RECOVERY_PROFILE, ...change };
      const { twoSidedProfile, proofStart, ...unmarked } = w.session();
      assert.ok(twoSidedProfile);
      assert.equal(checkSellerStart(w.root).size, 0);
      // The mark of an order from an earlier version is the digest of that version's own profile.
      await w.saveSession(marked ? { ...unmarked, twoSidedProfile: sha256Hex(canonicalize(profile)), ...(proofStart ? { proofStart } : {}) } : unmarked);
      w.saveProfile(profile);
      await w.holdsOnlyThisOrder(OTHER_VERSION);
      // An order whose place was given back is finished. Its old profile is only kept.
      if (!marked) {
        sql(w.f.storePath, db => {
          db.prepare("INSERT INTO kit_terminal_closures VALUES (?, 'aborted-by-other', ?, 'cleanup')").run(JOB, NOW);
          db.prepare('INSERT INTO kit_slot_retirements(job, job_retired) VALUES (?, 1)').run(JOB);
        });
        assert.deepEqual(w.hostStart().lines, []);
      }
    });
  }
}

test('a saved effect that cannot be read holds its order alone and is named at the start', async t => {
  for (const [name, damage] of [
    ['cut text that still names the order', value => value.slice(0, -40)],
    ['text that names nothing', () => '{"payload":'],
    ['changed record', value => value.replace('"state":"complete"', '"state":"changed"')],
    ['changed record that still shows the signature but no order', value => {
      const record = JSON.parse(value);
      delete record.payload.body.jobId;
      return JSON.stringify(record);
    }],
  ]) {
    await t.test(name, async t => {
      const w = await world(t);
      const row = w.state(db => db.prepare('SELECT id, value FROM seller_effects').get());
      assert.equal(checkSellerStart(w.root).size, 0);
      const write = value => w.state(db => db.prepare('UPDATE seller_effects SET value = ? WHERE id = ?').run(value, row.id));
      assert.notEqual(damage(row.value), row.value);
      write(damage(row.value));
      await w.holdsOnlyThisOrder(UNREADABLE);
      write(row.value);
      assert.equal(checkSellerStart(w.root).size, 0);
    });
  }
});

test('a committed order that was never paid does not stop the seller after its place was returned', async t => {
  const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE });
  f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 7 }) });
  const { agent } = await f.prepare();
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  await agent.close();
  const root = dirname(f.dir), pin = canonicalize(listingPin(f.listing)), write = work => sql(f.storePath, work);
  const operationId = wireOperationId({ seller: seller.claim, jobId: JOB, path: DACS_SELLER_HTTP_PATHS.commitments });
  // What the retirement of a proven unpaid order leaves.
  write(db => {
    db.prepare("INSERT INTO kit_terminal_closures VALUES (?, 'aborted-by-self', ?, 'cleanup')").run(JOB, NOW);
    db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)').run(JOB, buyer.claim, seller.claim, pin);
    db.prepare('INSERT INTO kit_job_owners VALUES (?, ?, ?, ?, ?, 1)').run(JOB, buyer.claim, seller.claim, pin, sha256Hex('agreement'));
    db.prepare('INSERT INTO kit_slot_retirements (job, job_retired, context_retired) VALUES (?, 1, 1)').run(JOB);
  });
  const refused = { code: 'previous_purchase_open' };
  assert.throws(() => checkSellerStart(root), refused, 'without the line nothing proves it unpaid');
  write(db => db.prepare('INSERT INTO kit_unpaid_order_lines VALUES (?, ?, ?)').run(JOB, sha256Hex('proof'),
    JSON.stringify([[sha256Hex('nonce'), operationId, sha256Hex('request'), 'completed']])));
  for (let turn = 0; turn < 2; turn++) assert.deepEqual(checkSellerStart(root), new Set());
  // A payment report that nothing refused holds this order alone.
  const tx = sha256Hex('transfer');
  write(db => db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(tx, JOB, sha256Hex('payment')));
  assert.deepEqual(checkSellerStart(root), new Set([JOB]));
  write(db => db.prepare('DELETE FROM kit_payment_transactions WHERE tx = ?').run(tx));
  assert.deepEqual(checkSellerStart(root), new Set());
});

test('an order set aside does not end the check of the other stores', async t => {
  const w = await world(t);
  w.saveProfile({ ...RECOVERY_PROFILE, base: 'a'.repeat(40) });
  assert.deepEqual(checkSellerStart(w.root), new Set([JOB]));
  writeFileSync(join(w.root, 'seller-party-vet.sqlite'), 'TEST not a database', { mode: 0o600 });
  // The lock and the seller's commands ask the same question.
  for (const check of [checkSellerStart, checkStoredOrders]) assert.throws(() => check(w.root), { code: 'previous_purchase_open' });
});

test('an unreadable effect that no order misses is named and holds nothing', async t => {
  const w = await world(t), id = 'signature:' + '0'.repeat(64);
  w.state(db => db.prepare('INSERT INTO seller_effects VALUES (?, ?)').run(id, '{"payload":'));
  assert.equal(checkSellerStart(w.root).size, 0);
  const { lines, listed } = w.hostStart();
  assert.deepEqual(listed, []);
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith(`Seller record "${id.slice(0, 26)}" cannot be read and names no order. `), lines[0]);
  const agent = await w.f.open();
  try { assert.equal(agent.durableSessionOf(JOB).jobId, JOB); } finally { await agent.close(); }
});
