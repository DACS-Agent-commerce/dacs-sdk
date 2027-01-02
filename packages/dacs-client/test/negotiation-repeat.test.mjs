import { fork } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash } from '@kynesyslabs/dacs/canonical';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forward, jobId, people, supported, time, world } from './helpers/buyer-talk-world.mjs';

// The world names its relay before the wire code loads. These two therefore come after it.
const { nextRepeat } = await import('../src/dacs/negotiation-repeat.mjs');
const { buyerTalkService } = await import('../src/dacs/rfq-adoption.mjs');
const { buyerWait } = await import('../src/dacs/negotiation-agreement-time.mjs');
const { openBuyerTalkStore } = await import('../src/host/buyer-talk-store.mjs');
const { createBuyerJournal } = await import('../src/dacs/negotiation-store.mjs');

const options = { skip: !supported && 'needs WebSocket and module hooks' };
// The relay takes one read in 1.1 seconds. These waits therefore run longer than the helper's.
async function eventually(check) {
  for (let i = 0; i < 600 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  return Boolean(check());
}
const NOTED = 'Your suggestion was noted.';

test('repeats run at 5, 15 and 30 seconds and then every 30 seconds. A missed time is skipped', () => {
  const at = seconds => nextRepeat(1_000, 1_000 + seconds * 1000) - 1_000;
  assert.deepEqual([0, 4.999, 5, 15, 29, 30, 59.999, 60, 100].map(at), [5, 5, 15, 30, 30, 60, 60, 90, 120].map(s => s * 1000));
});

// The purchase service over the real connection, driver, lifecycle and key check. Only the relay, the seller,
// the purchase row and the timer are stand-ins.
const unpaidRow = row => ({ get: () => structuredClone(row), transaction: run => run(), provenUnpaid: () => true, noDeal: () => true });

async function purchase(t) {
  const s = await world(), { talk } = s, { binding, operationId, accountId } = talk;
  const { listing, pin } = binding.authority.verifiedListing;
  const wallet = claim => '0x' + claim.split(':').at(-1);
  const terms = { listing: pin, preparedAt: new Date(talk.terms.preparedAt).toISOString(),
    buyer: { accountId, wallet: wallet(binding.buyer) }, seller: { claim: binding.seller, payee: wallet(binding.seller) },
    protocol: { jobId, partyCheck: 'two-sided', substrate: 'source-pinned-native-rfq' } };
  const row = { accountId, id: operationId, status: 'agreement_pending', kind: 'purchase', terms,
    termsHash: contentHash(terms), expiresAt: new Date(talk.sessionEnd).toISOString(), state: { protocol: { listing } } };
  const auth = { operationId, jobId, token: 'local' }, naps = [], cancelled = [];
  const sleep = (ms, signal) => new Promise(resolve => {
    const nap = { ms, done() { naps.splice(naps.indexOf(nap), 1); resolve(); } };
    naps.push(nap);
    signal.addEventListener('abort', () => naps.includes(nap) && nap.done());
    if (signal.aborted) nap.done();
  });
  let service;
  function begin(at) {
    // The key signs a personal stop only for a purchase that is marked as stopped too. No client code sets that mark yet.
    const lock = s.host.withJobLock;
    s.host.withJobLock = (id, run) => lock(id, facts => run({ ...facts, stopped: s.marked || facts.stopped }));
    const host = at === undefined ? s.host : { ...s.host, clock: { read: floor => Math.max(at, floor) } };
    host.savedJob = () => s.facts;
    service = buyerTalkService({ host, unpaid: unpaidRow(row), sleep,
      read(id, token) { assert.equal(token, 'local', 'only the saved token reads the purchase'); return structuredClone(row); },
      entry: async () => s.entry(),
      cancel(found) { cancelled.push(found); row.status = 'cancelled'; },
      purchase: { adopt: assert.fail, commit: assert.fail } });
  }
  begin();
  t.after(async () => { await service.close(); s.close(); });
  const step = (action, more) => service.talkStep({ ...auth, action, ...more });
  // Every message after the opening is lost on its way to the seller while `lost` is set.
  const deliver = s.relay.onBox;
  s.relay.onBox = box => s.lost && s.seller.channelId ? undefined : deliver(box);
  // Moves the clock to the next repeat and waits until the loop rests again.
  async function nextNap() {
    assert.ok(await eventually(() => naps.length === 1), 'the loop rests');
    const [nap] = naps;
    forward(nap.ms);
    const woke = time();
    nap.done();
    await eventually(() => naps.length === 1 || !naps.length && s.quiet);
    return woke;
  }
  const times = hash => s.relay.sent.filter(item => item === hash).length;
  return Object.assign(s, { row, step, naps, cancelled, nextNap, times, restartService(at) { s.restart(); begin(at); }, close: s.close,
    closeService: () => service.close(),
    async view() { const { ok, code, value } = await step('status'); assert.equal(ok, true, code); return value; } });
}

test('a lost offer is sent again as the same box at each time, and the loop answers the seller', options, async t => {
  const s = await purchase(t);
  s.lost = true;
  assert.deepEqual(await s.step('run'), { ok: false, code: 'unconfirmed' });
  assert.equal(s.seller.turns.length, 0);
  const box = s.relay.sent.at(-1), first = s.facts.talk.submissions[0].firstSubmitted;
  const after = [];
  for (let i = 0; i < 4; i++) {
    const before = s.times(box);
    after.push(Math.round((await s.nextNap() - first) / 1000));
    assert.ok(await eventually(() => s.times(box) === before + 1), 'one more attempt');
  }
  assert.deepEqual(after, [5, 15, 30, 60]);
  assert.equal(s.facts.talk.submissions[0].firstSubmitted, first);
  assert.equal(s.facts.lifecycle.outbox.length, 1);
  assert.equal(s.facts.talk.slots.filter(slot => slot.kind === 'offer').length, 1);
  const [{ bytes }] = s.facts.talk.slots.filter(slot => slot.kind === 'offer');
  assert.equal(s.signed.filter(text => text === bytes).length, 1, 'a repeat signs nothing');
  // The page may read as often as it likes. Reading neither sends nor moves a repeat.
  const sent = s.relay.sent.length, revision = s.facts.talk.revision;
  for (let i = 0; i < 3; i++) assert.equal((await s.view()).state, 'unconfirmed');
  assert.deepEqual([s.relay.sent.length, s.facts.talk.revision], [sent, revision]);
  s.lost = false;
  await s.nextNap();
  assert.ok(await eventually(() => s.seller.turns.length === 1));
  await s.sellerTurn('counter', { price: { amount: '9', currency: 'DEM' } });
  assert.ok(await eventually(() => s.seller.turns.length === 2), 'the answer needs no further call');
  assert.equal(s.seller.turns[1].type, 'accept');
  assert.ok(s.seller.receipts.length >= 1);
});

test('pause ends the repeats, a restart stays quiet and Go on repeats only the saved offer', options, async t => {
  const s = await purchase(t);
  s.lost = true;
  await s.step('run');
  const box = s.relay.sent.at(-1);
  await s.nextNap();
  const paused = await s.step('pause');
  assert.deepEqual([paused.value.state, paused.value.sentence], ['paused', 'Choose Go on to continue.']);
  assert.ok(await eventually(() => !s.naps.length), 'no repeat is left');
  const quiet = [s.relay.sent.length, s.signed.length];
  assert.equal((await s.step('unlock')).value.state, 'paused');
  assert.equal(s.facts.talk.paused, true);
  s.restartService();
  await s.step('run');
  forward(20_000);
  assert.equal((await s.view()).state, 'paused');
  assert.deepEqual([s.relay.sent.length, s.signed.length], quiet);
  assert.equal((await s.step('goOn', { revision: { talk: 0, lifecycle: 0 } })).ok, false);
  assert.equal(s.facts.talk.paused, true);
  const before = s.times(box);
  assert.equal((await s.step('goOn', { revision: (await s.view()).revision })).ok, true);
  assert.ok(await eventually(() => s.times(box) === before + 1), 'Go on repeats at once');
  assert.equal(s.facts.lifecycle.outbox.length, 1);
  assert.equal(s.facts.talk.slots.filter(slot => slot.kind === 'offer').length, 1);
});

test('every well-formed suggestion gets the same answer from before the call', options, async t => {
  const s = await purchase(t);
  await s.step('run');
  assert.ok(await eventually(() => s.seller.turns.length === 1));
  const { revision, ...before } = await s.view();
  const noted = { ...before, sentence: NOTED };
  for (const [suggestion, at] of [[{ action: 'accept' }, revision], [{ action: 'counter', amount: '99' }, revision],
    [{ action: 'counter', amount: '99' }, { talk: 0, lifecycle: 0 }], [{ action: 'decline', reason: 'price' }, undefined]]) {
    const { ok, value } = await s.step('suggest', { suggestion, revision: at });
    assert.equal(ok, true);
    assert.deepEqual(value, noted);
  }
  assert.deepEqual(await s.step('suggest', { suggestion: { action: 'pay' }, revision }), { ok: false, code: 'turn' });
  await assert.rejects(s.step('suggest', { suggestion: { action: 'accept' }, revision, token: 'other' }));
  assert.equal(s.seller.turns.length, 1);
});

test('status is answered after the purchase went on and names the payment state', options, async t => {
  const s = await purchase(t);
  await s.step('run');
  await s.step('pause');
  const lock = s.host.withJobLock;
  // A stage alone has no checked report and leaves the negotiated purchase paid.
  for (const [status, payment, state, stage] of [['awaiting_approval', 'committed', 'committed'], ['payment_uncertain', 'checking', 'checking'],
    ['settled_verified', 'paid', 'paid'], ['settled_verified', 'paid', 'paid', 'delivered']]) {
    s.host.withJobLock = (id, run) => lock(id, facts => run({ ...facts, payment }));
    s.row.status = status;
    s.row.state.protocol.stage = stage;
    s.restartService();
    s.host.withJobLock = (id, run) => lock(id, facts => run({ ...facts, payment }));
    const writes = s.writes.length;
    assert.equal((await s.view()).state, state);
    assert.equal(s.writes.length, writes, 'reading saves nothing');
    assert.equal((await s.step('run')).code, 'changed');
  }
});

async function refusedDelivery(t) {
  const s = await purchase(t);
  await s.step('run');
  assert.ok(await eventually(() => s.seller.turns.length === 1));
  await s.sellerTurn('accept', { acceptedSequence: 1 });
  assert.ok(await eventually(() => s.seller.proposals.length === 1));
  await s.closeService();
  const { lifecycle: life, talk } = s.facts;
  const entry = life.outbox.find(item => item.packet.kind === 'agreement-proposal');
  const reason = 'The transport reported that delivery was refused.';
  const recordedAt = time();
  Object.assign(entry, { state: 'rejected', reason, updatedAt: recordedAt });
  life.failure = { failureVersion: '1', class: 'transport', reason, packetId: entry.packet.packetId, recordedAt };
  life.updatedAt = recordedAt;
  life.revision++;
  return { s, talk, life, entry, reason };
}

test('refused delivery after buyer signing keeps the unpaid place through the last millisecond', options, async t => {
  const { s, talk, life, entry, reason } = await refusedDelivery(t);
  const signed = structuredClone(life.agreement), calls = s.signed.length;
  const limit = Math.min(talk.end, entry.queuedAt + talk.timeoutMs + 30_000);
  for (const at of [time(), limit]) {
    s.restartService(at);
    const result = await s.step('run');
    assert.equal(result.value?.state, 'held', result.code);
    assert.equal((await s.view()).sentence, reason + ' Your Agreement signature is saved.');
    assert.equal(s.row.status, 'agreement_pending');
    assert.deepEqual(s.cancelled, []);
    assert.deepEqual(s.facts.lifecycle.agreement, signed);
    await s.closeService();
  }
  s.restartService(limit + 1);
  assert.deepEqual(await s.step('run'), { ok: false, code: 'timeout' });
  assert.equal(s.facts.talk.terminalCause, 'timeout');
  assert.equal(s.facts.talk.lastClock, limit + 1);
  assert.equal((await s.view()).state, 'expired');
  assert.deepEqual(s.cancelled, [{ accountId: s.row.accountId, operationId: s.row.id }]);
  assert.deepEqual(s.facts.lifecycle.agreement, signed);
  assert.deepEqual([s.signed.length, s.seller.proposals.length], [calls, 1]);
});

test('idle status and show agree on timeout across clock rollback', options, async t => {
  const { s, talk, life } = await refusedDelivery(t);
  const { limit } = buyerWait(talk, life);
  s.restartService(limit + 1);
  assert.equal((await s.view()).state, 'expired');
  assert.equal(s.facts.talk.terminalCause, 'timeout');
  assert.equal(s.facts.talk.lastClock, limit + 1);
  await s.closeService();
  s.restartService(limit - 1);
  assert.equal((await s.view()).state, 'expired');
  assert.ok(s.facts.talk.lastClock > limit);
});

test('the buyer timer alone ends a refused delivery hold after the limit', options, async t => {
  const { s, talk, life } = await refusedDelivery(t);
  const { limit } = buyerWait(talk, life);
  assert.equal(s.row.status, 'agreement_pending');
  assert.equal(talk.terminalCause, undefined);
  s.restart();
  let at = limit;
  const host = { ...s.host, pendingTalks: () => [structuredClone(s.row)], clock: { read: () => at } };
  const service = buyerTalkService({ host: { ...host, savedJob: () => s.facts }, unpaid: unpaidRow(s.row),
    read: () => structuredClone(s.row),
    cancel() { s.row.status = 'cancelled'; } });
  t.after(() => service.close());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.row.status, 'agreement_pending');
  at++;
  assert.ok(await eventually(() => s.row.status === 'cancelled'), 'still held after limit without a buyer step');
  assert.equal(s.facts.talk.terminalCause, 'timeout');
});

async function database(t, timeout = false) {
  const { s, talk, life } = await refusedDelivery(t);
  const { limit } = buyerWait(talk, life);
  const { accountId, operationId, binding: { buyer } } = talk;
  const dir = mkdtempSync(join(tmpdir(), 'recover-buyer-')), path = join(dir, 'talk.sqlite');
  const db = new DatabaseSync(path, { timeout: 5000 });
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE operations (id TEXT UNIQUE, job_id TEXT UNIQUE, account_id TEXT, kind TEXT, status TEXT,
    withdrawn_at TEXT, terms TEXT, state TEXT);
    CREATE TABLE write_coordinates (operation_id TEXT);
    CREATE TABLE operation_events (operation_id TEXT, type TEXT);
    CREATE TABLE budget (held INTEGER, cancellations INTEGER);
    INSERT INTO budget VALUES (1, 0)`);
  s.row.state.protocol.paymentRequest = 'no payment request yet';
  db.prepare("INSERT INTO operations VALUES (?, ?, ?, 'purchase', 'agreement_pending', NULL, ?, ?)")
    .run(operationId, jobId, accountId, canonicalize(s.row.terms), canonicalize(s.row.state));
  const records = openBuyerTalkStore({ db, accountId, buyer, store: { transaction: (_db, run) => run() } });
  const saved = { ...talk, binding: { ...talk.binding, buyerRecord: {}, sellerRecord: {} } };
  if (timeout) Object.assign(saved, { terminalCause: 'timeout', lastClock: limit + 1 });
  db.prepare('INSERT INTO buyer_talks VALUES (?, ?, ?, ?, ?, ?)').run(jobId, operationId, accountId, buyer,
    canonicalize(saved), canonicalize(life));
  return { db, path, accountId, buyer, limit, row: s.row, records,
    count: () => Object.values(db.prepare('SELECT * FROM budget').get()),
    saved: () => records.talk.load('buyer', jobId).record };
}

// An Agreement signature that is only reserved: the program was killed right after the reservation ('reserved') or after the
// signing slot ('slot'), or its signer is still at work ('signing'). `s.answer` lets that signer answer.
async function reservation(t, at, restart = at !== 'signing') {
  const s = await purchase(t), { talk, lifecycle } = s.host.store;
  const cutAfter = (store, match) => {
    const save = store.compareAndSwap.bind(store);
    store.compareAndSwap = (...args) => {
      if (match(args[3])) s.cut = 'after ' + s.writes.length;
      return save(...args);
    };
  };
  if (at === 'reserved') cutAfter(lifecycle, next => next.agreementSigning === 'reserved');
  if (at === 'slot') cutAfter(talk, next => next.agreementApproval);
  s.key = { sign(bytes) {
    if (at !== 'signing' || !Buffer.from(bytes).toString().startsWith('dacs-payee-bound-agreement:v1:')) return people.buyer.sign(bytes);
    return new Promise(resolve => { s.answer = () => resolve(people.buyer.sign(bytes)); });
  } };
  await s.step('run');
  assert.ok(await eventually(() => s.seller.turns.length === 1));
  await s.sellerTurn('accept', { acceptedSequence: 1 });
  assert.ok(await eventually(() => at === 'signing' ? s.answer : s.process.stopped), 'the signature is reserved');
  if (restart) {
    if (at !== 'signing') await s.closeService();
    s.restartService();
  }
  const { lifecycle: life } = s.facts, before = [s.signed.length, s.relay.sent.length];
  assert.deepEqual([life.agreementSigning, life.agreement, life.session.status], ['reserved', undefined, 'accepted']);
  // Nothing was signed, sent or kept as a signature since the reservation.
  return Object.assign(s, { still() {
    assert.deepEqual([s.signed.length, s.relay.sent.length], before, 'nothing new is signed or sent');
    assert.equal(s.facts.lifecycle.agreement, undefined);
    assert.equal(s.facts.talk.slots.find(slot => slot.kind === 'agreement')?.signature, undefined);
    assert.equal(s.seller.proposals.length, 0);
  } });
}
const stopSaved = ({ stop, terminalCause }) => terminalCause === 'stopped' || stop?.reason === 'withdrawn';

for (const at of ['reserved', 'slot', 'signing']) {
  test(`Stop on an Agreement signature that is only reserved is saved before it is answered (${at})`, options, async t => {
    const s = await reservation(t, at, true), result = await s.step('stop');
    assert.ok(stopSaved(s.facts.talk), 'the stop is saved, answer ' + JSON.stringify(result));
    assert.equal(result.value?.state ?? result.code, 'stopped');
    s.answer?.();
    assert.equal((await s.step('approveAgreement', { revision: { talk: s.facts.talk.revision, lifecycle: s.facts.lifecycle.revision },
      agreementHash: s.facts.talk.plan.agreementHash })).ok, false);
    // Before the signing slot the stop is still owed to the seller. The unpaid purchase then ends later, and only once.
    assert.ok([0, 1].includes(s.cancelled.length));
    s.still();
  });
}

test('Stop during the Agreement signature is saved at once, and the late answer is neither saved nor sent', options, async t => {
  const s = await reservation(t, 'signing'), answer = s.step('stop');
  assert.ok(await eventually(() => stopSaved(s.facts.talk)), 'saved while the signer is still at work');
  s.answer();
  const { ok, code } = await answer;
  assert.equal(ok, false);
  assert.ok(['stopped', 'changed'].includes(code), code);
  assert.equal(s.cancelled.length, 1);
  s.still();
});

for (const when of ['before', 'after']) for (const at of ['reserved', 'slot']) {
  test(`a program killed ${when} the Stop on a reserved signature is saved (${at}) never answers ok`, options, async t => {
    const s = await reservation(t, at), store = s.host.store.talk, save = store.compareAndSwap.bind(store);
    store.compareAndSwap = (...args) => {
      if (stopSaved(args[3])) s.cut = when + ' ' + s.writes.length;
      return save(...args);
    };
    const result = await s.step('stop').catch(() => null);
    assert.notEqual(result?.ok, true, 'a killed program answers nothing');
    assert.equal(s.process.stopped, true, 'the program reached the save');
    assert.equal(stopSaved(s.facts.talk), when === 'after');
    s.still();
  });
}

test('the alarm and restart keep a commitment, signed or unclear payment, and unreadable evidence', options, async t => {
  const { db, accountId, buyer: claim, limit, row, count, saved } = await database(t);
  const { buyer } = await import('./helpers/timeout-buyer.mjs');
  const { transfer, intentFor } = await import('./helpers/unpaid-world.mjs');
  const { walletFactsSync } = await import('../src/dacs/unpaid-closing.mjs');
  const wallet = row.terms.buyer.wallet;
  const signed = transfer('pending', 'native', wallet, 'Agreement', { sign: hash => people.buyer.sign(hash).toString('hex') });
  let entries = [], at = limit, alarm;
  const journal = { entriesSync() { if (entries === null) throw new Error('unreadable'); return entries; } };
  const open = () => buyer(db, { accountId, buyer: claim, now: () => at, journal,
    sleep: (ms, signal) => new Promise(resolve => { alarm = { ms, wake: resolve, signal }; }) });
  const reset = db.prepare('SELECT talk FROM buyer_talks').get().talk;
  for (const change of ['commitment', 'signature', 'unclear', 'unreadable', 'damaged row', 'handoff']) {
    db.prepare('UPDATE buyer_talks SET talk = ?').run(reset);
    db.prepare('UPDATE operations SET state = ?').run(canonicalize(row.state));
    entries = [];
    at = limit;
    alarm = null;
    const service = open();
    assert.ok(await eventually(() => alarm));
    assert.equal(alarm.ms, 1);
    if (change === 'signature') {
      entries = [[intentFor(signed), signed]];
      assert.equal(walletFactsSync(journal, { wallet, claimsKey: 'claims', now: at }).signed, 'present');
    } else if (change === 'unreadable') entries = null;
    else if (change === 'unclear') entries = [['claims', { claims: [{}] }]];
    else if (change === 'handoff') db.exec("UPDATE operations SET status = 'payment_uncertain'");
    else {
      const state = structuredClone(row.state);
      if (change === 'commitment') state.protocol.commitmentRequest = { saved: true };
      else delete state.protocol;
      db.prepare('UPDATE operations SET state = ?').run(canonicalize(state));
    }
    at++;
    alarm.wake();
    await new Promise(resolve => setImmediate(resolve));
    await service.close();
    assert.equal(saved().terminalCause, 'timeout');
    assert.deepEqual(count(), [1, 0], change);
    const restart = open();
    await new Promise(resolve => setImmediate(resolve));
    await restart.close();
    assert.deepEqual(count(), [1, 0], change + ' after restart');
  }
});

test('a failed timeout write and failed cancel back off until saved or closed', options, async t => {
  const { s, talk, life } = await refusedDelivery(t);
  const { limit } = buyerWait(talk, life);
  let at = limit, calls = 0, failures = 1;
  s.restart();
  const alarms = [], original = s.host.store.talk.compareAndSwap;
  s.host.store.talk.compareAndSwap = (...args) => {
    if (failures-- > 0) throw new Error('write busy');
    return original(...args);
  };
  const start = () => buyerTalkService({ host: { ...s.host, savedJob: () => s.facts,
    pendingTalks: () => [structuredClone(s.row)], clock: { read: () => at } },
    unpaid: unpaidRow(s.row), sleep: (ms, signal) => new Promise(resolve => alarms.push({ ms, signal, wake: resolve })),
    cancel() { if (++calls < 3) throw new Error('cancel busy'); s.row.status = 'cancelled'; } });
  const service = start();
  t.after(() => service.close());
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  for (const ms of [1, 5000, 10000, 20000]) {
    assert.equal(alarms.length, 1, 'one alarm for ' + ms);
    const alarm = alarms.shift();
    assert.equal(alarm.ms, ms);
    at += ms;
    alarm.wake();
    await tick();
  }
  assert.equal(s.row.status, 'cancelled');
  assert.equal(alarms.length, 0);
  s.row.status = 'agreement_pending';
  calls = 0;
  const again = start();
  await tick();
  await again.close();
  assert.ok(alarms[0].signal.aborted);
  alarms.shift().wake();
  await tick();
  assert.equal(calls, 1);
});

test('the hold alarm is capped and dropped when the talk ends', options, async t => {
  const { s, talk, life } = await refusedDelivery(t);
  const { limit } = buyerWait(talk, life);
  s.restart();
  const alarms = [];
  function start() {
    return buyerTalkService({ host: { ...s.host, pendingTalks: () => [structuredClone(s.row)] },
      read: () => structuredClone(s.row), unpaid: unpaidRow(s.row), cancel: assert.fail,
      sleep: (ms, signal) => new Promise(resolve => alarms.push({ ms, signal, wake: resolve })) });
  }
  const ordinary = start();
  t.after(() => ordinary.close());
  assert.ok(await eventually(() => alarms.length));
  s.facts.talk.terminalCause = 'stopped';
  await ordinary.talkStep({ jobId, operationId: s.row.id, action: 'status' });
  const dropped = alarms[0].signal.aborted;
  await ordinary.close();
  delete s.facts.talk.terminalCause;
  Object.assign(s.facts.talk, { end: limit + 3_000_000_000, timeoutMs: 3_000_000_000 });
  const distant = start();
  t.after(() => distant.close());
  assert.ok(await eventually(() => alarms.length === 2));
  assert.deepEqual({ dropped, delay: alarms[1].ms }, { dropped: true, delay: 2_147_483_647 });
});

test('two buyer processes recover one timeout and release the budget once', options, async t => {
  const { path, accountId, buyer, limit, count } = await database(t, true);
  const children = [1, 2].map(() => fork(new URL('./helpers/timeout-buyer.mjs', import.meta.url),
    [path, accountId, buyer, String(limit + 1)]));
  t.after(() => children.forEach(child => child.kill()));
  const exits = children.map(child => once(child, 'exit'));
  const ready = await Promise.all(children.map(child => once(child, 'message', { signal: AbortSignal.timeout(20000) })));
  assert.deepEqual(ready.map(([message]) => message), ['ready', 'ready']);
  const answers = children.map(child => once(child, 'message', { signal: AbortSignal.timeout(20000) }));
  children.forEach(child => child.send('go'));
  assert.deepEqual((await Promise.all(answers)).map(([message]) => message), [[], []]);
  assert.deepEqual(await Promise.all(exits), [[0, null], [0, null]]);
  assert.deepEqual(count(), [0, 1]);
});

test('reopened buyer stores time out by themselves and return the account and wallet places', options, async t => {
  const { s, talk, life } = await refusedDelivery(t);
  const { limit } = buyerWait(talk, life), { accountId, operationId, binding: { buyer } } = talk;
  const dir = mkdtempSync(join(tmpdir(), 'proposal-wait-')), path = join(dir, 'talk.sqlite');
  const nextId = jobId.slice(0, -1) + '2';
  const next = { ...s.talk, jobId: nextId, operationId: 'other', revision: 0,
    binding: { ...s.talk.binding, jobId: nextId, operationId: 'other', buyerRecord: {}, sellerRecord: {} },
    limits: { ...talk.limits, jobId: nextId } };
  let db = new DatabaseSync(path), at = limit, alarm, service, interrupted = true;
  t.after(async () => { await service?.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec('CREATE TABLE operations (id TEXT UNIQUE, job_id TEXT UNIQUE, account_id TEXT, kind TEXT, status TEXT, withdrawn_at TEXT)');
  for (const item of [talk, next]) db.prepare("INSERT INTO operations VALUES (?, ?, ?, 'purchase', 'agreement_pending', NULL)")
    .run(item.operationId, item.jobId, accountId);
  const open = limits => openBuyerTalkStore({ db, accountId, buyer, limits, stopped: () => false, checkStart: () => true,
    store: { transaction: (_db, run) => run() } });
  open();
  db.prepare('INSERT INTO buyer_talks VALUES (?, ?, ?, ?, ?, ?)').run(jobId, operationId, accountId, buyer,
    canonicalize({ ...talk, binding: { ...talk.binding, buyerRecord: {}, sellerRecord: {} } }), canonicalize(life));
  const reserve = (maxUnpaidPerAccount, maxUnpaidPerWallet) => {
    const records = open({ maxUnpaidPerAccount, maxUnpaidPerWallet });
    return records.withCapacityLock(() => records.withJobLock(nextId, () => records.talk.create(next).status));
  };
  const saved = () => open().talk.load('buyer', jobId).record;
  const cancellations = [];
  function reopen() {
    db.close();
    db = new DatabaseSync(path);
    const store = open();
    const journal = createBuyerJournal({ ...store, accountId, wallMs: () => at, monotonicMs: () => 0 });
    const host = { ...s.host, store, journal, withJobLock: store.withJobLock, clock: { read: floor => Math.max(at, floor) },
      pendingTalks: () => store.pendingTalks().map(() => structuredClone(s.row)) };
    service = buyerTalkService({ host: { ...host, savedJob: store.savedJob }, unpaid: unpaidRow(s.row),
      read: () => structuredClone(s.row),
      sleep: (ms, signal) => new Promise(resolve => {
        alarm = { ms, wake: resolve };
        signal.addEventListener('abort', () => resolve(), { once: true });
      }),
      cancel(request) {
        const { terminalCause, lastClock } = saved();
        cancellations.push({ request, terminalCause, lastClock });
        if (interrupted) throw new Error('interrupted after timeout');
        db.prepare("UPDATE operations SET status = 'cancelled' WHERE job_id = ?").run(jobId);
        s.row.status = 'cancelled';
      } });
  }
  reopen();
  assert.equal(await reserve(1, 2), 'busy');
  assert.equal(await reserve(2, 1), 'busy');
  assert.equal(saved().terminalCause, undefined);
  assert.ok(await eventually(() => alarm), 'restart schedules the remaining wait without a step');
  assert.equal(alarm.ms, 1);
  at++;
  alarm.wake();
  assert.ok(await eventually(() => cancellations.length === 1));
  const call = { request: { accountId, operationId }, terminalCause: 'timeout', lastClock: at };
  assert.deepEqual(cancellations, [call]);
  await service.close();
  at = limit - 1;
  interrupted = false;
  reopen();
  assert.ok(await eventually(() => cancellations.length === 2));
  assert.deepEqual(cancellations, [call, call]);
  assert.equal((await service.talkStep({ jobId, operationId, action: 'status' })).value.state, 'expired');
  assert.equal(await reserve(1, 1), 'created');
});

// The clock of the process only moves forward. The case that waits for the last time therefore comes last.
for (const proved of [true, false]) {
  test(`the unpaid purchase ends only once the own stop ${proved ? 'is proved' : 'has passed its last time'}`, options, async t => {
    const s = await purchase(t);
    await s.step('run');
    assert.ok(await eventually(() => s.seller.turns.length === 1));
    await s.sellerReceipt(s.seller.turns[0]);
    assert.ok(await eventually(() => s.facts.lifecycle.outbox[0].state === 'acknowledged'));
    assert.equal((await s.step('stop')).value.state, 'stopped');
    s.marked = proved;
    await s.nextNap();
    if (proved) {
      assert.ok(await eventually(() => s.seller.turns.length === 2));
      assert.equal(s.seller.turns[1].type, 'abort');
    }
    assert.deepEqual(s.cancelled, [], 'an unproved stop keeps the purchase');
    assert.equal((await s.view()).sentence, 'The talk stopped.');
    if (proved) await s.sellerReceipt(s.seller.turns[1]);
    else {
      s.quiet = true;
      forward(s.facts.talk.stop.cutoff - time() + 1);
      for (const nap of [...s.naps]) nap.done();
    }
    assert.ok(await eventually(() => s.cancelled.length));
    assert.deepEqual(s.cancelled, [{ accountId: s.row.accountId, operationId: s.row.id }]);
    assert.ok(await eventually(() => !s.naps.length));
    assert.equal(s.seller.turns.length, proved ? 2 : 1);
    const { sentence } = await s.view();
    assert.equal(sentence, (proved ? 'The talk stopped.' : 'Time ran out.') + ' Nothing was bought or paid.');
  });
}
