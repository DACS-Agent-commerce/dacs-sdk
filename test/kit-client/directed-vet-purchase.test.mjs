import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ports, world } from './directed-vet-world.mjs';
import { DatabaseSync } from 'node:sqlite';

const { TWO_SIDED_PURCHASE_SCHEMA: PURCHASE_STATE_SCHEMA } = await import('../../packages/dacs-client/src/purchase-state-schema.mjs');
const { createSqlitePurchaseStore } = await import('../../packages/dacs-client/src/seams/purchase-store-not-wired.mjs');
const vet = await import('../../packages/dacs-client/src/dacs/two-sided-vet.mjs');
const { createProtocolPurchases } = await import('../../packages/dacs-client/src/dacs/protocol-purchases.mjs');
const file = t => {
  const directory = mkdtempSync(join(tmpdir(), 'two-sided-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'purchase.db');
};
const waiting = { code: 'vet_signature_required' };

test('only a complete two-sided check can be joined', t => {
  const all = ports({});
  for (const key of Object.keys(all)) {
    for (const value of [undefined, null, {}]) assert.throws(() => vet.createTwoSidedVet({ ...all, [key]: value }), TypeError);
  }
  const check = vet.createTwoSidedVet(all);
  assert.equal(vet.isTwoSidedVet(check), true);
  assert.equal(vet.isTwoSidedVet({ ...check }), false);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(PURCHASE_STATE_SCHEMA);
  assert.throws(() => createProtocolPurchases({ db, store: createSqlitePurchaseStore(), dacsProtocol: { twoSidedVet: {} } }), /invalid two-sided check/);
});

test('only a definite admission refusal ends a purchase', () => {
  const status = answer => vet.classifyAdmission(() => answer).status;
  assert.equal(status({ ok: true }), 'ok');
  for (const code of ['NOT-LISTED', 'OTHER-VERSION', 'MISSING', 'OTHER-SESSION', 'OTHER-PARTY']) {
    assert.equal(status({ ok: false, error: { code: 'ADMISSION-' + code } }), 'ended');
  }
  for (const value of [null, {}, { ok: 1 }, { ok: false, error: { code: 'ADMISSION-LISTED-TWICE' } }]) assert.equal(status(value), 'unknown');
  assert.equal(vet.classifyAdmission(() => { throw Error(); }).status, 'unknown');
});

test('a question has three retries and a review ends at the earlier deadline', async () => {
  let count = 0;
  await assert.rejects(vet.boundedOrdinaryAsk(() => { count++; throw Error('pending'); }), /pending/);
  assert.equal(count, 4);
  assert.equal(await vet.boundedOrdinaryAsk(n => { if (n < 3) throw Error(); return n; }), 3);
  assert.equal(vet.SLOW_BUYER_CHALLENGE_MS, 600000);
  for (const [jobDeadline, limit] of [[300000, 300000], [700000, 600000]]) {
    for (const now of [10001, limit - 1, limit, limit + 1]) {
      assert.equal(vet.isSlowBuyerWindowOpen({ challengeExpiresAt: 600000, jobDeadline, now }), now < limit);
    }
  }
});

test('one payment clock and fixed terms govern the purchase and the agreement stays held', async t => {
  const { db, joined, get, now } = await world(file(t));
  t.after(() => db.close());
  assert.throws(() => joined.usePaymentClock(() => 0), TypeError);
  await joined.usePaymentClock(now);
  assert.equal(get().terms.protocol.partyCheck, 'two-sided');
  assert.equal(get().state.protocol.versionAdmission.party, get().terms.seller.claim);
  assert.deepEqual(get().state.protocol.sellerProfile, get().terms.protocol.wireProfile);
  assert.deepEqual(get().terms.protocol.credentialLimits, { domain: 7776000, lei: 7776000 });
  let saves = 0;
  await assert.rejects(joined.step(get(), () => saves++), { code: 'vet_not_passed' });
  assert.equal(saves, 0);
});

test('the credential answer and pass commit with the record and restarts keep the exact message', async t => {
  for (const phase of ['prepare', 'accepted', 'before', 'decision', 'question', 'write']) {
    const path = file(t);
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./directed-vet-world.mjs', import.meta.url)), path, phase], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', phase + ' ' + child.stderr);
    const committed = ['decision', 'question', 'write'].includes(phase);
    const db = new DatabaseSync(path);
    for (const table of ['credential_reads', 'credential_passes', 'directed_vet_rows']) {
      assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, Number(committed), phase + ' ' + table);
    }
    assert.equal(db.prepare('SELECT vet_operation_id FROM operations').get().vet_operation_id !== null, committed);
    db.prepare('INSERT INTO credential_ages VALUES (?, ?, ?)').run('buyer', JSON.stringify({ all: 7 }), 12);
    db.close();
    const w = await world(path);
    t.after(() => w.db.close());
    assert.equal(w.get().terms.protocol.credentialLimits.domain, 7776000);
    assert.equal(w.state.writes, 0);
    if (phase === 'write') {
      assert.equal(w.state.lookups, 1);
      assert.equal((await w.joined.signature(w.get())).message, null);
      assert.equal(w.state.writes, 0);
      continue;
    }
    await assert.rejects(w.context(), waiting);
    assert.equal(w.state.reads, committed ? 0 : 1);
    const { message } = await w.joined.signature(w.get());
    assert.match(message, /^dacs-composite:v1:[0-9a-f]{64}$/);
    if (phase === 'question') assert.equal(message, child.stdout);
    assert.equal((await w.joined.signature(w.get())).message, message);
    assert.equal(w.state.writes, 0);
  }
});

test('an unreadable list holds the wallet and a removed seller stops a late answer', async t => {
  const w = await world(file(t));
  t.after(() => w.db.close());
  await assert.rejects(w.context(), waiting);
  assert.ok((await w.joined.signature(w.get())).message);
  w.state.list = undefined;
  await assert.rejects(w.joined.signature(w.get()), { code: 'admission_unknown' });
  assert.equal(w.get().status, 'agreement_pending');
  w.state.list = [];
  await assert.rejects(w.joined.signature(w.get(), 'late'), { code: 'purchase_not_open' });
  assert.equal(w.get().status, 'cancelled');
  assert.equal(w.state.writes, 0);
});

test('a check record whose write stopped is asked for again with the same bytes, once at a time, until the order ends', async t => {
  const path = file(t), asked = [];
  let answer = () => { throw Object.assign(Error('no'), { code: 'paid-write-permit-required' }); };
  const resume = async request => { asked.push([request.logicalAddress, JSON.stringify(request.record)]); return answer(); };
  let w = await world(path, undefined, undefined, { resume, sent: request => { asked.push([request.logicalAddress, JSON.stringify(request.record)]); answer(); } });
  await assert.rejects(w.context(), waiting);
  await w.joined.signature(w.get());
  const signature = new Uint8Array(64).fill(1), refused = { code: 'paid-write-permit-required' };
  await assert.rejects(w.joined.signature(w.get(), signature), refused);
  await assert.rejects(w.joined.signature(w.get()), refused);
  assert.equal(asked.length, 2);
  w.db.close();
  w = await world(path, undefined, undefined, { resume });
  t.after(() => w.db.close());
  // Two tabs: while one question is open, the other call only reads.
  let decide;
  answer = () => new Promise(resolve => { decide = resolve; });
  const first = w.joined.signature(w.get());
  while (!decide) await new Promise(setImmediate);
  assert.equal((await w.joined.signature(w.get())).message, null);
  assert.equal(asked.length, 3);
  decide(null);
  await first;
  assert.equal(new Set(asked.map(String)).size, 1);
  assert.equal(w.state.writes, 0);
  w.ops.transition(w.get().id, 'agreement_pending', 'cancelled', { event: 'cancelled' });
  await assert.rejects(w.joined.signature(w.get()), { code: 'purchase_not_open' });
  assert.equal(asked.length, 3);
});

test('a damaged requirement closes only a proven unpaid purchase', async t => {
  const path = file(t);
  const w = await world(path);
  w.db.exec("UPDATE operations SET terms = json_remove(terms, '$.protocol.requirement')");
  w.journal.clear = false;
  await assert.rejects(w.context(), { code: 'payment_state_unknown' });
  assert.equal(w.get().status, 'agreement_pending');
  w.db.close();
  const next = await world(path);
  t.after(() => next.db.close());
  assert.equal(next.get().state.protocol.endReason, 'withdrawn by us, reason: our record of the check is missing or was changed');
  assert.equal(next.state.reads, 0);
});

// The two-sided cases, a missing handout and a cancelled payment, are in pay-rows-two-sided-guard.test.mjs.
test('the guard checks the saved status of an ordinary handout under the payment lock', async t => {
  const { receiptWorld } = await import('../../packages/dacs-client/test/helpers/seller-receipt-reservation-world.mjs');
  for (const mode of ['ended', 'open']) {
    const w = await receiptWorld(t, { bindPurchase: true });
    const { sourceCapability } = w.p.config.walletAgreement;
    assert.equal(sourceCapability, w.p.config.nativeAgreementPayment);
    assert.ok(sourceCapability.pins);
    w.change({ paymentRequest: 'no payment request yet' });
    const journalEntries = await w.journal.entries();
    w.journal.entriesSync = () => journalEntries;
    await w.commit();
    await w.approve();
    const { payment } = globalThis[Symbol.for('TEST-wallet-protocol-flow')];
    const current = w.get();
    assert.equal(current.status, 'payment_handoff');
    const lane = payment.withPaymentLane;
    payment.withPaymentLane = async (_, work) => {
      payment.withPaymentLane = lane;
      if (mode === 'ended') w.p.ops.transition(current.id, current.status, 'cancelled', { event: 'cancelled' });
      return work();
    };
    if (mode === 'open') {
      await w.pay();
      // This order is ordinary: only a two-sided handoff changes the request mark. The issued guard is what allows one payment.
      assert.equal(w.get().state.protocol.paymentRequest, 'no payment request yet');
      assert.equal(w.get().state.protocol.nativePaymentLaneIssued, true);
      assert.equal(w.effects.guards, 1);
      await assert.rejects(w.pay(), { code: 'native_payment_already_issued' });
    } else {
      await assert.rejects(w.pay(), { code: 'native_payment_lane_held' });
      assert.equal(w.effects.guards, 0);
      assert.equal(w.get().state.protocol.nativePaymentLaneIssued, undefined);
    }
  }
});
