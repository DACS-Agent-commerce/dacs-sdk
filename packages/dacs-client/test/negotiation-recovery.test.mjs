import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { buildNegotiationMessage, rfqLifecyclePacketId } from '@kynesyslabs/dacs/negotiate';
import { firstSubmitted, firstTurnDeadline } from '../src/dacs/negotiation-clock.mjs';
import { createBuyerJournal, createTalkStore } from '../src/dacs/negotiation-store.mjs';
import { jobId as gateJobId, savedJob } from './helpers/negotiation-gate.mjs';
import { buyer, now, seller, signature } from './helpers/negotiation-limits.mjs';
import { wrongTurnReason } from './helpers/negotiation-peer.mjs';

const jobId = '0'.repeat(25) + '1';
const channelId = 'pair';
const facts = {
  operationId: 'purchase', jobId, consent: { agreement: true }, binding: { item: 'book' },
  terms: { preparedAt: 1000, timeoutSec: 300, deadlineSecAfterCommit: 21600 },
  limits: {
    jobId, listing: { listingId: 'list', version: 1, contentHash: 'pin' }, item: 'book',
    seller: 'seller', answerMode: 'ask', firstOffer: '8', topPrice: '9.5', until: 4_000_000, currency: 'DEM',
  },
};
const missing = { status: 'missing' };
const refusal = code => ({ ok: false, code });
const copy = structuredClone;

function fixture() {
  const trace = [];
  const f = { wall: 1000, ticks: 0, trace };
  let gate = Promise.resolve();
  function store(name) {
    return {
      load(role, id) {
        trace.push('load ' + name);
        assert.deepEqual([role, id], ['buyer', jobId]);
        if (f.readError && name === 'talk') return f.readError;
        return f[name] ? { status: 'ok', record: copy(f[name]) } : missing;
      },
      create(record) {
        if (f.createResult) return f.createResult(record);
        if (f[name]) return { status: 'existing', record: copy(f[name]) };
        return write(name, 'created', record);
      },
      compareAndSwap(role, id, revision, record) {
        assert.deepEqual([role, id, record.revision], ['buyer', jobId, revision + 1]);
        if (!f[name]) return missing;
        if (f[name].revision !== revision || f.stale) return { status: 'stale' };
        return write(name, 'written', record);
      },
    };
  }
  function write(name, status, record) {
    trace.push('write ' + name);
    if (f.crash === 'before') throw new Error('interrupted');
    f[name] = copy(record);
    f.afterWrite?.();
    if (f.crash === 'after') throw new Error('interrupted');
    return { status, record: copy(record) };
  }
  const account = {
    accountId: 'buyer', talk: store('talk'), lifecycle: store('lifecycle'),
    wallMs: () => f.wall, monotonicMs: () => f.ticks,
    async withCapacityLock(work) {
      trace.push('capacity');
      try { return await work(); } finally { trace.push('free'); }
    },
    async withJobLock(id, work) {
      assert.equal(id, jobId);
      const previous = gate;
      let release;
      gate = new Promise(resolve => { release = resolve; });
      await previous;
      trace.push('lock');
      try { return await work(); } finally { trace.push('unlock'); release(); }
    },
  };
  const restart = () => createBuyerJournal(account);
  const revision = () => ({ talk: f.talk.revision, lifecycle: f.lifecycle?.revision ?? null });
  const record = (id, cutoff = f.talk.end) => f.journal.recordSubmission(jobId, revision(), id, cutoff);
  return Object.assign(f, { account, restart, revision, record, journal: restart() });
}

// Other writers use the same job lock and revision as the journal.
async function update(f, change) {
  const { talk } = createTalkStore(f.account);
  await f.account.withJobLock(jobId, async () => {
    const { record } = await talk.load('buyer', jobId);
    change(record);
    const revision = record.revision++;
    const result = await talk.compareAndSwap('buyer', jobId, revision, record);
    assert.equal(result.status, 'written');
  });
}

async function queued(...packets) {
  const f = fixture();
  assert.equal((await f.journal.start(facts)).ok, true);
  assert.equal((await f.journal.reserveChannel(jobId, f.revision(), channelId)).ok, true);
  f.lifecycle = {
    role: 'buyer', jobId, channelId, storeVersion: 2, revision: 3, createdAt: 1000, updatedAt: 2000,
    buyerNonce: 'first', sellerNonce: 'second', bindingHash: 'bound', authority: facts.binding,
    transcript: [], numberGiven: packets.length, inboxPacketIds: [], processedMessages: [],
    session: {
      timeoutMs: 300_000, startedAt: 1000, awaitingSince: 1000, status: 'open',
      buyer: { primaryClaim: 'buyer' }, seller: { primaryClaim: 'seller' },
    },
    outbox: packets.map(packetId => ({
      packet: { kind: 'turn', packetVersion: '1', packetId, jobId, channelId, sender: 'buyer', recipient: 'seller', message: packetId },
      state: 'pending', attempts: 0, queuedAt: 2000, updatedAt: 2000,
    })),
  };
  await update(f, row => {
    for (const id of packets) row.boxes[id] = 'sealed-' + id;
    row.lastClock = 2000;
  });
  f.wall = 3000;
  return f;
}

test('Store binds both stores and creates one immutable purchase under capacity then job lock', async () => {
  const f = fixture();
  for (const name of ['lifecycle', 'talk']) {
    for (const method of ['load', 'create', 'compareAndSwap']) {
      const broken = { ...f.account[name], [method]: null };
      assert.throws(() => createBuyerJournal({ ...f.account, [name]: broken }), TypeError);
    }
  }
  for (const name of ['withCapacityLock', 'withJobLock', 'wallMs', 'monotonicMs']) {
    assert.throws(() => createBuyerJournal({ ...f.account, [name]: null }), TypeError);
  }
  assert.deepEqual(f.trace, []);
  const result = await f.journal.start(facts);
  assert.deepEqual(f.trace, ['capacity', 'lock', 'load talk', 'write talk', 'unlock', 'free']);
  assert.deepEqual(result.value, f.talk);
  assert.deepEqual(f.revision(), { talk: 0, lifecycle: null });
  assert.deepEqual([f.talk.end, f.talk.sessionEnd, f.talk.signBy], [4_000_000, 5_800_000, 3_670_000]);
  result.value.limits.until = 0;
  const starts = await Promise.all([f.journal.start(facts), f.journal.start(facts)]);
  assert.deepEqual(starts.map(item => item.value), [f.talk, f.talk]);
  for (const change of [
    { operationId: 'other' }, { binding: { item: 'other' } }, { consent: { agreement: false } },
    { limits: { ...facts.limits, until: 9_000_000 } },
  ]) {
    assert.deepEqual(await f.journal.start({ ...facts, ...change }), refusal('busy'));
  }
  assert.equal(f.trace.filter(entry => entry === 'write talk').length, 1);
});

test('Store holds lost or uncertain records and reloads conflicting revisions under lock', async () => {
  const f = fixture();
  for (const status of ['unsupported', 'corrupt', 'unavailable']) {
    f.readError = status === 'unsupported' ? { status, version: 3 } : { status, reason: 'unreadable' };
    assert.deepEqual(await f.journal.start(facts), refusal('store'));
    assert.equal(f.talk, undefined);
  }
  f.readError = null;
  assert.deepEqual(await f.journal.start(facts), refusal('missing'));
  assert.deepEqual(f.trace.slice(-3), ['load talk', 'unlock', 'free']);
  f.journal = f.restart();
  f.createResult = record => ({ status: 'existing', record: { ...record, operationId: 'other' } });
  assert.deepEqual(await f.journal.start(facts), refusal('store'));
  f.journal = f.restart();
  f.createResult = record => {
    f.talk = copy(record);
    return { status: 'existing', record };
  };
  assert.equal((await f.journal.start(facts)).value.paused, true);
  f.stale = true;
  f.wall++;
  assert.deepEqual(await f.journal.checkpoint(jobId), refusal('changed'));
  assert.deepEqual(f.trace.slice(-4), ['lock', 'load talk', 'load talk', 'unlock']);
  const good = f.talk;
  for (const change of [{ storeVersion: 2 }, { jobId: 'other' }, { accountId: 'other' }, { role: 'seller' }, { end: 1000 }]) {
    f.talk = { ...good, ...change };
    assert.deepEqual(await f.journal.checkpoint(jobId), refusal('store'));
  }
  f.talk = null;
  assert.deepEqual(await f.journal.start(facts), refusal('missing'));
  assert.deepEqual(await f.restart().checkpoint(jobId), refusal('missing'));
  f.createResult = () => ({ status: 'conflict', reason: 'occupied' });
  assert.deepEqual(await f.restart().start(facts), refusal('missing'));
  assert.deepEqual(f.trace.slice(-4), ['load talk', 'load talk', 'unlock', 'free']);
});

test('Go on stays required across interrupted creation, channel reservation and checkpoint', async () => {
  for (const step of ['create', 'reserve', 'checkpoint']) {
    for (const crash of ['before', 'after']) {
      const f = fixture();
      if (step !== 'create') await f.journal.start(facts);
      if (step === 'checkpoint') {
        await f.journal.reserveChannel(jobId, f.revision(), channelId);
        f.wall++;
      }
      f.crash = crash;
      const result = step === 'create' ? await f.journal.start(facts)
        : step === 'reserve' ? await f.journal.reserveChannel(jobId, f.revision(), channelId)
          : await f.journal.checkpoint(jobId);
      assert.deepEqual(result, refusal('store'));
      f.crash = null;
      f.wall = 5000;
      const missingTalk = step === 'create' && crash === 'before';
      const reserved = step === 'checkpoint' || (step === 'reserve' && crash === 'after');
      const resumed = await f.restart().start(facts);
      assert.equal(resumed.value.paused, !missingTalk);
      assert.equal(resumed.value.channelId, reserved ? channelId : undefined);
      assert.equal(resumed.value.openedAt, reserved ? 1000 : undefined);
      if (reserved) assert.equal(firstTurnDeadline(resumed.value, f.wall), 301_000);
      assert.equal(resumed.value.end, 4_000_000);
    }
  }
});

test('Clock expires every open submission on restart behind saved time and retains timely proof', async () => {
  for (const wall of [2999, 3000, 3001, 303_000, 303_001]) {
    const f = await queued('counter', 'stop');
    await f.record('counter');
    await f.record('stop');
    const snapshot = copy(f.talk);
    f.wall = wall;
    const journal = f.restart();
    f.wall = Math.max(3000, wall);
    const result = await journal.checkpoint(jobId);
    const expired = wall < 3000 || wall > 303_000;
    assert.equal(result.value.lastClock, Math.max(wall, 3000));
    assert.deepEqual(f.talk.submissions.map(item => !!item.expired), [expired, expired]);
    assert.equal(f.talk.paused, true);
    f.talk = snapshot;
    await update(f, row => { row.submissions[1].proof = { kind: 'receipt', verifiedAt: 3000 }; });
    f.wall = wall;
    await f.restart().checkpoint(jobId);
    assert.equal(!!f.talk.submissions[0].expired, expired);
    assert.equal(f.talk.submissions[1].expired, undefined);
    assert.equal(f.talk.submissions[1].proof.verifiedAt, 3000);
    f.wall = Math.max(3001, wall);
    await f.restart().checkpoint(jobId);
    assert.equal(!!f.talk.submissions[0].expired, expired);
  }
});

test('Clock commits pause and expiry together across an interrupted restart', async () => {
  for (const crash of ['before', 'after']) {
    const f = await queued('counter');
    await f.record('counter');
    f.crash = crash;
    f.wall = 303_001;
    assert.deepEqual(await f.restart().checkpoint(jobId), refusal('store'));
    assert.equal(f.talk.paused, crash === 'after');
    assert.equal(!!f.talk.submissions[0].expired, crash === 'after');
    f.crash = null;
    const reopened = await f.restart().checkpoint(jobId);
    assert.equal(reopened.value.paused, true);
    assert.equal(reopened.value.submissions[0].expired, true);
    assert.equal(firstSubmitted(reopened.value, 'counter'), 3000);
    assert.equal(reopened.value.lastClock, 303_001);
  }
});

test('First send saves each time before an attempt and keeps it through retry and interruption', async () => {
  for (const crash of ['before', 'after', null]) {
    const f = await queued('offer', 'stop');
    f.crash = crash;
    const result = await f.record('offer');
    assert.equal(result.ok, crash === null);
    const expected = crash === 'before' ? null : 3000;
    assert.equal(firstSubmitted(f.talk, 'offer'), expected);
    f.crash = null;
    f.wall = 9000;
    f.journal = f.restart();
    assert.deepEqual(await f.record('offer'), refusal('paused'));
    assert.equal(firstSubmitted(f.talk, 'offer'), expected);
    assert.equal(firstSubmitted(f.talk, 'stop'), null);
    await update(f, row => { row.paused = false; });
    assert.equal((await f.record('offer')).ok, true);
    f.wall = 11_000;
    assert.equal((await f.record('stop')).ok, true);
    f.wall = 12_000;
    assert.equal((await f.record('offer')).ok, true);
    assert.equal(firstSubmitted(f.talk, 'offer'), expected ?? 9000);
    assert.equal(firstSubmitted(f.talk, 'stop'), 11_000);
    assert.equal(f.talk.submissions.length, 2);
  }
});

test('First send requires the saved box, matching outbox and both current revisions', async () => {
  const f = await queued('accept');
  for (const field of ['talk', 'lifecycle']) {
    const stale = { ...f.revision(), [field]: 99 };
    assert.deepEqual(await f.journal.recordSubmission(jobId, stale, 'accept', f.talk.end), refusal('changed'));
  }
  assert.deepEqual(await f.record('other'), refusal('missing'));
  const lifecycle = f.lifecycle;
  f.lifecycle = null;
  assert.deepEqual(await f.record('accept'), refusal('missing'));
  f.lifecycle = { ...lifecycle, channelId: 'other' };
  assert.deepEqual(await f.record('accept'), refusal('store'));
  f.lifecycle = lifecycle;
  f.lifecycle.outbox[0].state = 'acknowledged';
  assert.deepEqual(await f.record('accept'), refusal('changed'));
  f.lifecycle.outbox[0].state = 'pending';
  await update(f, row => { row.stop = { reason: 'withdrawn' }; });
  assert.deepEqual(await f.record('accept'), refusal('stopped'));
  assert.deepEqual(f.talk.submissions, []);
});

test('First send checks queue and confirmation limits before and after the write', async () => {
  for (const id of ['offer', 'counter', 'accept', 'reject', 'stop']) {
    for (const delta of [-1, 0, 1]) {
      const f = await queued(id);
      f.wall = 302_000 + delta;
      assert.equal((await f.record(id)).ok, delta <= 0);
      assert.equal(firstSubmitted(f.talk, id), delta <= 0 ? f.wall : null);
      if (delta <= 0) {
        f.wall += 300_000;
        assert.equal((await f.record(id)).ok, true);
        f.wall++;
        assert.deepEqual(await f.record(id), refusal('late'));
        assert.equal(f.talk.submissions[0].expired, true);
      }
    }
  }
  const f = await queued('reject');
  assert.deepEqual(await f.record('reject', 2999), refusal('late'));
  f.afterWrite = () => { f.wall = 303_001; };
  assert.deepEqual(await f.record('reject'), refusal('late'));
  assert.equal(f.talk.submissions[0].expired, true);
  assert.equal((await f.restart().checkpoint(jobId)).value.submissions[0].expired, true);
});

async function stopFixture() {
  const f = await queued('offer', 'abort');
  for (const { packet } of f.lifecycle.outbox) {
    const { packetId: type, ...fields } = packet;
    const sequence = type === 'abort' ? 101 : 1;
    const body = type === 'abort' ? { reason: 'withdrawn' } : { price: '8' };
    const message = { type, channelId, sequence, sender: 'buyer', body };
    fields.message = Buffer.from(JSON.stringify(message)).toString('base64url');
    packet.message = fields.message;
    packet.packetId = rfqLifecyclePacketId(fields);
    f.talk.boxes[packet.packetId] = f.talk.boxes[type];
    delete f.talk.boxes[type];
  }
  const [offer, abort] = f.lifecycle.outbox.map(entry => entry.packet.packetId);
  const local = { reason: 'withdrawn', sequence: 101, cutoff: 303_000, displaced: false, authorized: true };
  const slots = [{ id: ['turn', 101], kind: 'abort', channelId }];
  const peerRow = { packetId: 'peer', kind: 'turn', type: 'abort', sequence: 2 };
  return Object.assign(f, { offer, abort, local, slots, peerRow });
}

async function reopenStopped(f, { stop, heldPeerAbort, incoming, slots, terminalCause } = {}) {
  await update(f, row => {
    delete row.stop;
    delete row.heldPeerAbort;
    delete row.incoming;
    delete row.slots;
    delete row.terminalCause;
    if (stop) row.stop = stop;
    if (heldPeerAbort) row.heldPeerAbort = heldPeerAbort;
    if (incoming) row.incoming = incoming;
    if (slots) row.slots = slots;
    if (terminalCause) row.terminalCause = terminalCause;
  });
  f.journal = f.restart();
  assert.deepEqual(await f.record(f.offer), refusal('paused'));
  assert.deepEqual(await f.record(f.abort), refusal('paused'));
  await update(f, row => { row.paused = false; });
}

test('Go on permits the saved local abort after an uncertain lower retry and keeps both first times', async () => {
  const f = await stopFixture();
  assert.equal((await f.record(f.offer)).ok, true);
  Object.assign(f.lifecycle.outbox[0], { state: 'indeterminate', attempts: 1 });
  await reopenStopped(f, { stop: f.local, slots: f.slots });
  f.wall = 4000;
  assert.equal((await f.record(f.offer)).ok, true);
  assert.equal((await f.record(f.abort)).ok, true);
  f.wall = 5000;
  assert.equal((await f.record(f.abort)).ok, true);
  assert.equal(firstSubmitted(f.talk, f.offer), 3000);
  assert.equal(firstSubmitted(f.talk, f.abort), 4000);
  assert.equal(f.talk.stop.sequence, 101);
  assert.equal(f.talk.stop.reason, 'withdrawn');
  f.wall = 303_001;
  assert.deepEqual(await f.record(f.abort), refusal('late'));
});

test('Go on permits only the submitted lower box while a peer abort waits for proof', async () => {
  const f = await stopFixture();
  assert.equal((await f.record(f.offer)).ok, true);
  await reopenStopped(f, { heldPeerAbort: f.peerRow.packetId, incoming: [f.peerRow] });
  assert.deepEqual(await f.journal.reserveChannel(jobId, f.revision(), channelId), refusal('stopped'));
  assert.deepEqual(await f.record(f.abort), refusal('stopped'));
  f.wall = 303_000;
  const retry = await f.record(f.offer);
  assert.equal(retry.ok, true);
  assert.equal(retry.value.boxes[f.offer], 'sealed-offer');
  assert.equal(firstSubmitted(f.talk, f.offer), 3000);
  const saved = copy(f.talk);
  f.talk.boxes[f.offer] = 'other';
  assert.deepEqual(await f.record(f.offer), refusal('store'));
  f.talk = copy(saved);
  f.talk.submissions[0].proof = { verifiedAt: f.wall };
  assert.deepEqual(await f.record(f.offer), refusal('changed'));
  f.talk = saved;
  f.wall++;
  assert.deepEqual(await f.record(f.offer), refusal('late'));
});

test('A stopped job holds unsigned business, displaced or mismatched aborts and ended work', async () => {
  const f = await stopFixture();
  await reopenStopped(f, { heldPeerAbort: f.peerRow.packetId, incoming: [f.peerRow] });
  assert.deepEqual(await f.record(f.offer), refusal('stopped'));
  await update(f, row => { delete row.heldPeerAbort; delete row.incoming; row.slots = f.slots; });
  for (const change of [
    { sequence: 102 }, { reason: 'invalid-message' }, { displaced: true }, { authorized: false },
  ]) {
    f.talk.stop = { ...f.local, ...change };
    assert.deepEqual(await f.record(f.abort), refusal('stopped'));
  }
  f.talk.stop = f.local;
  for (const badSlots of [[], [{ id: ['turn', 102], kind: 'abort', channelId }], [{ id: ['turn', 101], kind: 'abort', channelId: 'other' }],
    [...f.slots, { id: ['agreement'], kind: 'agreement' }]]) {
    f.talk.slots = badSlots;
    assert.deepEqual(await f.record(f.abort), refusal('stopped'));
  }
  f.talk.slots = f.slots;
  const saved = copy(f.talk);
  for (const end of [{ terminalCause: 'late' }, { terminalCause: 'channel-failure' }, { closedAt: 3000 }, { purchase: {} }, { agreementApproval: {} }]) {
    f.talk = { ...saved, ...end };
    assert.deepEqual(await f.record(f.abort), refusal('stopped'));
  }
  f.talk = saved;
  assert.deepEqual(await f.journal.reserveChannel(jobId, f.revision(), channelId), refusal('stopped'));
  f.talk.stop = { ...f.local, cutoff: 2999 };
  assert.deepEqual(await f.record(f.abort), refusal('late'));
  f.talk.stop = f.local;
  assert.deepEqual(await f.record(f.abort, 2999), refusal('late'));
  assert.deepEqual(f.talk.submissions, []);
  assert.equal((await f.record(f.abort, 3000)).ok, true);
});

test('Lower retries require the saved number and packet of a pending stop', async () => {
  const f = await stopFixture();
  await f.record(f.offer);
  for (const patch of [
    { heldPeerAbort: f.peerRow.packetId, incoming: [{ ...f.peerRow, sequence: 1 }] },
    { heldPeerAbort: f.peerRow.packetId, incoming: [{ ...f.peerRow, done: true }] },
    { heldPeerAbort: f.peerRow.packetId, incoming: [] },
  ]) {
    await update(f, row => { Object.assign(row, patch); });
    assert.deepEqual(await f.record(f.offer), refusal('stopped'));
  }
  await update(f, row => {
    delete row.heldPeerAbort;
    delete row.incoming;
    row.stop = { ...f.local, authorized: false };
  });
  assert.deepEqual(await f.record(f.offer), refusal('stopped'));
  await update(f, row => { row.stop = f.local; });
  assert.equal((await f.record(f.offer)).ok, true);
  f.lifecycle.outbox[0].packet.message = 'other';
  assert.deepEqual(await f.record(f.offer), refusal('stopped'));
});

test('First send requires one buyer packet and a live lifecycle', async () => {
  const f = await queued('offer');
  const saved = copy(f.lifecycle);
  f.lifecycle.outbox.push(copy(f.lifecycle.outbox[0]));
  assert.deepEqual(await f.record('offer'), refusal('store'));
  for (const change of [{ sender: 'seller' }, { recipient: 'other' }]) {
    f.lifecycle = copy(saved);
    Object.assign(f.lifecycle.outbox[0].packet, change);
    assert.deepEqual(await f.record('offer'), refusal('store'));
  }
  for (const end of [{ failure: { class: 'timeout' } }, { agreement: {} }, { session: { ...saved.session, status: 'aborted' } }]) {
    f.lifecycle = { ...saved, ...end };
    assert.deepEqual(await f.record('offer'), refusal('stopped'));
  }
  assert.deepEqual(f.talk.submissions, []);
});

test('A saved local abort keeps its first attempt across a restart after the write', async () => {
  const f = await stopFixture();
  await reopenStopped(f, { stop: f.local, slots: f.slots });
  f.crash = 'after';
  assert.deepEqual(await f.record(f.abort), refusal('store'));
  assert.equal(firstSubmitted(f.talk, f.abort), 3000);
  f.crash = null;
  f.wall = 8000;
  await reopenStopped(f, { stop: f.local, slots: f.slots });
  assert.equal((await f.record(f.abort)).ok, true);
  assert.equal(firstSubmitted(f.talk, f.abort), 3000);
  assert.equal(firstSubmitted(f.talk, f.offer), null);
});

test('Store holds invalid saved times and revisions separately from a live clock error', async () => {
  const f = await queued('offer');
  await f.record('offer');
  const saved = copy(f.talk);
  for (const change of [
    { lastClock: -1 }, { revision: -1 }, { openedAt: null },
    { terms: { ...saved.terms, timeoutSec: 10 } },
    { submissions: [{ ...saved.submissions[0], firstSubmitted: -1 }] },
    { submissions: [{ ...saved.submissions[0], proof: {} }] },
    { submissions: [{ ...saved.submissions[0], proof: { verifiedAt: 2999 } }] },
  ]) {
    f.talk = { ...saved, ...change };
    assert.deepEqual(await f.journal.checkpoint(jobId), refusal('store'));
  }
  f.talk = saved;
  f.wall = -1;
  assert.deepEqual(await f.journal.checkpoint(jobId), refusal('changed'));
});

test('Store holds invalid lifecycle counters before a submission', async () => {
  const f = await queued('offer');
  const saved = copy(f.lifecycle);
  for (const corrupt of [
    row => { row.revision = -1; },
    row => { row.session.awaitingSince = null; },
    row => { row.outbox[0].queuedAt = -1; },
    row => { row.outbox[0].attempts = 0.1; },
  ]) {
    f.lifecycle = copy(saved);
    corrupt(f.lifecycle);
    assert.deepEqual(await f.record('offer'), refusal('store'));
  }
  assert.deepEqual(f.talk.submissions, []);
});

test('Clock persists the reading past a slow attempt cutoff while confirmation remains open', async () => {
  const f = await queued('counter');
  f.afterWrite = () => { f.wall = 5001; };
  assert.deepEqual(await f.record('counter', 5000), refusal('late'));
  assert.equal(f.talk.lastClock, 5001);
  assert.equal(firstSubmitted(f.talk, 'counter'), 3000);
  assert.equal(f.talk.submissions[0].expired, undefined);
  f.afterWrite = null;
  f.wall = 5000;
  const restarted = await f.restart().checkpoint(jobId);
  assert.equal(restarted.value.submissions[0].expired, true);
});

test('Stale revisions preserve the current revision unless recovery must save expiry', async () => {
  const f = await queued('offer');
  await f.record('offer');
  const current = copy(f.talk);
  const stale = { ...f.revision(), talk: current.revision - 1 };
  f.wall++;
  assert.deepEqual(await f.journal.recordSubmission(jobId, stale, 'offer', current.end), refusal('changed'));
  assert.deepEqual(f.talk, current);
  assert.deepEqual(await f.journal.reserveChannel(jobId, stale, channelId), refusal('changed'));
  assert.deepEqual(f.talk, current);
  f.wall = 303_001;
  assert.deepEqual(await f.journal.recordSubmission(jobId, stale, 'offer', current.end), refusal('changed'));
  assert.equal(f.talk.submissions[0].expired, true);
});

test('Store requires separate records and a named buyer account', () => {
  const { account } = fixture();
  assert.throws(() => createTalkStore({ ...account, lifecycle: account.talk }), TypeError);
  for (const accountId of ['', undefined]) {
    assert.throws(() => createBuyerJournal({ ...account, accountId }), TypeError);
  }
});

test('Start uses the prepared time and last signature time inclusively', async () => {
  for (const [wall, code] of [[999, 'changed'], [1000, null], [3_670_000, null], [3_670_001, 'late']]) {
    const f = fixture();
    f.wall = wall;
    const result = await f.restart().start(facts);
    if (code) {
      assert.deepEqual(result, refusal(code));
      assert.equal(f.talk, undefined);
    } else {
      assert.equal(result.ok, true);
      assert.equal(result.value.lastClock, wall);
    }
  }
});

test('An uncertain creation holds a missing record and requires an identical existing record', async () => {
  const f = fixture();
  f.crash = 'before';
  assert.deepEqual(await f.journal.start(facts), refusal('store'));
  f.crash = null;
  assert.deepEqual(await f.journal.start(facts), refusal('missing'));
  assert.equal(f.talk, undefined);
  f.createResult = record => ({ status: 'existing', record: { ...record, lastClock: record.lastClock + 1 } });
  assert.deepEqual(await f.restart().start(facts), refusal('store'));
});

test('Channel reservation checks both revisions, the signing window and the saved pair', async () => {
  const f = fixture();
  await f.journal.start(facts);
  const reserve = revision => f.journal.reserveChannel(jobId, revision, channelId);
  assert.deepEqual(await reserve({ talk: 0, lifecycle: 0 }), refusal('changed'));
  assert.deepEqual(await reserve({ talk: 1, lifecycle: null }), refusal('changed'));
  assert.equal(f.talk.channelId, undefined);
  f.wall = f.talk.signBy;
  const reserved = await reserve(f.revision());
  assert.equal(reserved.ok, true);
  assert.equal(reserved.value.openedAt, f.wall);
  assert.deepEqual(await f.journal.reserveChannel(jobId, f.revision(), 'other'), refusal('changed'));
  assert.equal(f.talk.channelId, channelId);
  const late = fixture();
  await late.journal.start(facts);
  late.wall = late.talk.signBy + 1;
  assert.deepEqual(await late.journal.reserveChannel(jobId, late.revision(), channelId), refusal('late'));
  assert.equal(late.talk.channelId, undefined);
});

test('First send requires a turn with consistent queue, wait and attempt times', async () => {
  const f = await queued('reject');
  const saved = copy(f.lifecycle);
  for (const change of [
    row => { row.outbox[0].attempts = 1; },
    row => { row.outbox[0].packet.kind = 'agreement-proposal'; },
    row => { row.outbox[0].queuedAt = f.wall + 1; },
    row => { row.session.awaitingSince = f.wall + 1; },
  ]) {
    f.lifecycle = copy(saved);
    change(f.lifecycle);
    assert.deepEqual(await f.record('reject'), refusal('changed'));
    assert.deepEqual(f.talk.submissions, []);
  }
  f.lifecycle = saved;
  assert.equal((await f.record('reject')).ok, true);
  f.lifecycle.outbox[0].queuedAt = ++f.wall;
  assert.deepEqual(await f.record('reject'), refusal('changed'));
  assert.equal(firstSubmitted(f.talk, 'reject'), 3000);
});

test('The talk end caps the queue and confirmation even with a later attempt cutoff', async () => {
  for (const delta of [0, 1]) {
    const f = await queued('reject');
    f.lifecycle.outbox[0].queuedAt = f.talk.end - 1;
    f.wall = f.talk.end + delta;
    const result = await f.record('reject', f.talk.end + 1000);
    assert.equal(result.ok, delta === 0);
    assert.equal(firstSubmitted(f.talk, 'reject'), delta === 0 ? f.talk.end : null);
    if (result.ok) {
      f.wall++;
      assert.deepEqual(await f.record('reject', f.talk.end + 1000), refusal('late'));
      assert.equal(f.talk.submissions[0].expired, true);
    }
  }
});

test('Lower retry is refused when an even lower pending turn was never sent', async () => {
  const f = await queued('first', 'second', 'abort');
  const seqs = { first: 1, second: 3, abort: 103 };
  for (const entry of f.lifecycle.outbox) {
    const { packet } = entry;
    const { packetId: name, ...fields } = packet;
    const message = {
      type: name === 'abort' ? 'abort' : 'offer', channelId, sequence: seqs[name], sender: 'buyer',
      body: name === 'abort' ? { reason: 'withdrawn' } : { price: '8' },
    };
    fields.message = Buffer.from(JSON.stringify(message)).toString('base64url');
    packet.message = fields.message;
    packet.packetId = rfqLifecyclePacketId(fields);
    f.talk.boxes[packet.packetId] = f.talk.boxes[name];
    delete f.talk.boxes[name];
  }
  const [first, second] = f.lifecycle.outbox.map(entry => entry.packet.packetId);
  assert.equal((await f.record(second)).ok, true);
  // Under a live stop, second is refused because lower turn first was never sent.
  const stop = { reason: 'withdrawn', sequence: 103, cutoff: 303_000, displaced: false, authorized: true };
  const slots = [{ id: ['turn', 103], kind: 'abort', channelId }];
  await update(f, row => { row.stop = stop; row.slots = slots; });
  assert.deepEqual(await f.record(second), refusal('stopped'));
  // Under a held peer abort, second is likewise refused.
  const peerRow = { packetId: 'peer', kind: 'turn', type: 'abort', sequence: 5 };
  await update(f, row => { delete row.stop; delete row.slots; row.heldPeerAbort = peerRow.packetId; row.incoming = [peerRow]; });
  assert.deepEqual(await f.record(second), refusal('stopped'));
  // Once first was submitted too, first is the lowest unproven and second stays refused.
  await update(f, row => { delete row.heldPeerAbort; delete row.incoming; });
  assert.equal((await f.record(first)).ok, true);
  await update(f, row => { row.stop = stop; row.slots = slots; });
  assert.equal((await f.record(first)).ok, true);
  assert.deepEqual(await f.record(second), refusal('stopped'));
});

test('Store enforces stop.failure, safe cutoff, abort body reason and max-turns owed checks', async t => {
  const f = await stopFixture();
  const makeAbort = (reason, sequence = 101, extra = {}) => {
    const entry = f.lifecycle.outbox[1];
    const { packet } = entry;
    const fields = { ...packet };
    delete fields.packetId;
    fields.message = Buffer.from(JSON.stringify({ type: 'abort', channelId, sequence, sender: 'buyer', body: { reason }, ...extra }))
      .toString('base64url');
    packet.message = fields.message;
    packet.packetId = rfqLifecyclePacketId(fields);
    f.talk.boxes[packet.packetId] = 'sealed-abort';
    f.abort = packet.packetId;
  };
  await reopenStopped(f, { stop: { ...f.local, cutoff: undefined }, slots: f.slots });
  assert.deepEqual(await f.record(f.abort), refusal('stopped'));
  await reopenStopped(f, { stop: { ...f.local, reason: 'channel-failure', failure: 'invalid-message' }, slots: f.slots });
  assert.deepEqual(await f.record(f.abort), refusal('stopped'));
  makeAbort('channel-failure');
  await reopenStopped(f, { stop: { ...f.local, reason: 'channel-failure', failure: 'channel-failure' }, slots: f.slots });
  assert.equal((await f.record(f.abort)).ok, true);
  // Crafted message keys cannot overwrite outbox entry state.
  const f2 = await stopFixture();
  assert.equal((await f2.record(f2.offer)).ok, true);
  {
    const entry = f2.lifecycle.outbox[1];
    const fields = { ...entry.packet };
    delete fields.packetId;
    fields.message = Buffer.from(JSON.stringify({
      type: 'abort', channelId, sequence: 101, sender: 'buyer',
      body: { reason: 'channel-failure' }, state: 'pending', packet: { packetId: 'fake' },
    })).toString('base64url');
    entry.packet.message = fields.message;
    entry.packet.packetId = rfqLifecyclePacketId(fields);
    entry.state = 'acknowledged';
    f2.talk.boxes[entry.packet.packetId] = 'sealed-abort';
  }
  await reopenStopped(f2, { stop: { ...f2.local, reason: 'channel-failure', failure: 'channel-failure' }, slots: f2.slots });
  assert.deepEqual(await f2.record(f2.offer), refusal('stopped'));
  // Mismatched abort body reason in outbox refuses.
  makeAbort('withdrawn');
  await reopenStopped(f, { stop: { ...f.local, reason: 'channel-failure', failure: 'channel-failure' }, slots: f.slots });
  assert.deepEqual(await f.record(f.abort), refusal('stopped'));

  // Replayable max-turns fixture: legal excess refuses, malformed excess allows with matching stop.failure.
  const verify = t.mock.method(crypto, 'verify', () => true);
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  for (const malformed of [false, true]) {
    const saved = await savedJob(21_600, 3, { timeoutSec: 300, until: now + 4_000_000 });
    const { lifecycle: life, talk } = saved.facts;
    const { channelId: cid } = life;
    const signTurn = (msg, signer) => Buffer.from(canonicalize({
      ...msg, signature: { signatureVersion: '1', algorithm: 'ed25519', signer, value: signature },
    })).toString('base64url');
    const pkt = (sender, recipient, message) => {
      const base = { packetVersion: '1', jobId: gateJobId, channelId: cid, sender, recipient, kind: 'turn', message };
      return { ...base, packetId: rfqLifecyclePacketId(base) };
    };
    const offer = buildNegotiationMessage({
      canonicalChannelMessageVersion: '1', channelId: cid, type: 'offer', sender: buyer,
      sentAt: now, sequence: 1, body: { rfqBodyVersion: '1', price: { amount: '8', currency: 'DEM' } },
    });
    const offerMsg = signTurn(offer.message, buyer);
    const offerPkt = pkt(buyer, seller, offerMsg);
    const counterRaw = buildNegotiationMessage({
      canonicalChannelMessageVersion: '1', channelId: cid, type: 'counter', sender: seller,
      sentAt: now, sequence: 2, refs: { repliesTo: 1 },
      body: { rfqBodyVersion: '1', price: { amount: '9', currency: 'DEM' } },
    });
    const cPkt = pkt(seller, buyer, signTurn(counterRaw.message, seller));
    const buyerCounterRaw = buildNegotiationMessage({
      canonicalChannelMessageVersion: '1', channelId: cid, type: 'counter', sender: buyer,
      sentAt: now, sequence: 3, refs: { repliesTo: 2 },
      body: { rfqBodyVersion: '1', price: { amount: '8', currency: 'DEM' } },
    });
    const bcMsg = signTurn(buyerCounterRaw.message, buyer);
    const bcPkt = pkt(buyer, seller, bcMsg);
    const sellerExcessRaw = buildNegotiationMessage({
      canonicalChannelMessageVersion: '1', channelId: cid, type: malformed ? 'offer' : 'counter', sender: seller,
      sentAt: now, sequence: 4, ...(malformed ? {} : { refs: { repliesTo: 3 } }),
      body: { rfqBodyVersion: '1', price: { amount: '8', currency: 'DEM' } },
    });
    const excessPkt = pkt(seller, buyer, signTurn(sellerExcessRaw.message, seller));
    const real = fixture();
    real.wall = now;
    const realFacts = {
      operationId: talk.operationId, jobId: gateJobId, consent: talk.consent, binding: talk.binding,
      terms: talk.terms, limits: talk.limits,
    };
    const realAccount = {
      ...real.account,
      withJobLock: async (id, work) => {
        assert.equal(id, gateJobId);
        return work();
      },
      talk: {
        ...real.account.talk,
        load: (role, id) => { assert.equal(id, gateJobId); return real.talk ? { status: 'ok', record: copy(real.talk) } : missing; },
        compareAndSwap: (role, id, revision, record) => {
          assert.deepEqual([role, id, record.revision], ['buyer', gateJobId, revision + 1]);
          if (!real.talk) return missing;
          if (real.talk.revision !== revision) return { status: 'stale' };
          real.talk = copy(record);
          return { status: 'written', record: copy(record) };
        },
      },
      lifecycle: {
        ...real.account.lifecycle,
        load: (role, id) => { assert.equal(id, gateJobId); return real.lifecycle ? { status: 'ok', record: copy(real.lifecycle) } : missing; },
      },
    };
    const realJournal = createBuyerJournal(realAccount);
    const realRev = () => ({ talk: real.talk.revision, lifecycle: real.lifecycle?.revision ?? null });
    assert.equal((await realJournal.start(realFacts)).ok, true);
    assert.equal((await realJournal.reserveChannel(gateJobId, realRev(), cid)).ok, true);
    const abortBuilt = buildNegotiationMessage({
      canonicalChannelMessageVersion: '1', channelId: cid, type: 'abort', sender: buyer,
      sentAt: now, sequence: 104, body: { rfqBodyVersion: '1', reason: 'invalid-message' },
    });
    const abortPkt = pkt(buyer, seller, signTurn(abortBuilt.message, buyer));
    real.lifecycle = {
      ...life, revision: 3, createdAt: now, updatedAt: now, numberGiven: 104,
      transcript: [
        { sequence: 1, messageHash: offer.messageHash, message: offerMsg },
        { sequence: 2, messageHash: counterRaw.messageHash, message: cPkt.message },
        { sequence: 3, messageHash: buyerCounterRaw.messageHash, message: bcMsg },
      ],
      inboxPacketIds: [cPkt.packetId, excessPkt.packetId],
      processedMessages: [],
      wrongMessage: { sequence: 4, messageHash: sellerExcessRaw.messageHash, message: excessPkt.message, packetId: excessPkt.packetId },
      session: {
        ...life.session, startedAt: now, awaitingSince: now, lastSequence: 4, expectedSender: seller,
        lastMessageHash: sellerExcessRaw.messageHash, turnCount: 4, status: 'max-turns',
        terminalReason: wrongTurnReason('max-turns'),
      },
      outbox: [
        { packet: offerPkt, state: 'acknowledged', attempts: 1, queuedAt: now, updatedAt: now },
        { packet: bcPkt, state: 'acknowledged', attempts: 1, queuedAt: now, updatedAt: now },
        { packet: abortPkt, state: 'pending', attempts: 0, queuedAt: now, updatedAt: now },
      ],
    };
    const stop = { reason: 'invalid-message', failure: 'invalid-message', sequence: 104, cutoff: now + 300_000, displaced: false };
    const slots = [{ id: ['turn', 104], kind: 'abort', channelId: cid }];
    await realAccount.withJobLock(gateJobId, async () => {
      const { record } = await realAccount.talk.load('buyer', gateJobId);
      record.boxes[abortPkt.packetId] = 'sealed-abort';
      record.lastClock = now;
      record.stop = stop;
      record.slots = slots;
      const rev = record.revision++;
      assert.equal((await realAccount.talk.compareAndSwap('buyer', gateJobId, rev, record)).status, 'written');
    });
    assert.equal((await realJournal.recordSubmission(gateJobId, realRev(), abortPkt.packetId, real.talk.end)).ok, malformed);
    if (malformed) {
      await realAccount.withJobLock(gateJobId, async () => {
        const { record } = await realAccount.talk.load('buyer', gateJobId);
        record.stop = { ...stop, failure: undefined };
        const rev = record.revision++;
        assert.equal((await realAccount.talk.compareAndSwap('buyer', gateJobId, rev, record)).status, 'written');
      });
      assert.deepEqual(await realJournal.recordSubmission(gateJobId, realRev(), abortPkt.packetId, real.talk.end), refusal('stopped'));
    }
  }
});
