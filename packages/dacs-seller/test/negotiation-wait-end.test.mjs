import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import './helpers/kit-guard-fixture.mjs';
import { initial, jobId } from './helpers/negotiation-store.mjs';

const { provenEnd } = await import('../src/dacs/negotiation/proven-end.mjs');
const { validTalkShape } = await import('../src/dacs/negotiation/talk-schema.mjs');
const { classifyDurablePoint } = await import('../src/dacs/negotiation/recovery-checks.mjs');
const { createAgreementReader } = await import('../src/dacs/negotiation/agreement-step.mjs');
const { createTalkWorker } = await import('../src/dacs/negotiation/worker.mjs');
const { createTalkScheduler } = await import('../src/dacs/negotiation/scheduler.mjs');
const { schedule } = await import('../src/dacs/negotiation/clock.mjs');
const { parseTurnPacket } = await import('../src/dacs/negotiation/order.mjs');
const { pendingTurnsOf, waitEnd } = await import('../src/dacs/negotiation/wait-end.mjs');
const hash = value => sha256Hex(canonicalize(value));
const T = 60_000;
const A = initial().lastClock;
const { buyer, seller } = initial().binding;
const channelId = hash('ch');
const opening = role => ({ unsigned: { openVersion: '1', role }, signature: { value: role } });

function packet(sequence, type, sender, { refs, body } = {}) {
  const unsigned = { canonicalChannelMessageVersion: '1', channelId, sequence, sender, sentAt: A, type,
    body: { rfqBodyVersion: '1', ...body }, ...(refs ? { refs } : {}) };
  const message = { ...unsigned, signature: { algorithm: 'ed25519', signer: sender, value: 'sig-' + sequence } };
  return { kind: 'turn', packetVersion: '1', packetId: `p${sequence}-${type}-${sender === buyer ? 'b' : 's'}`, jobId, channelId, sender,
    recipient: sender === buyer ? seller : buyer, message: Buffer.from(JSON.stringify(message)).toString('base64url') };
}
const unsignedOf = value => {
  const unsigned = JSON.parse(Buffer.from(value.message, 'base64url').toString('utf8'));
  delete unsigned.signature;
  return unsigned;
};
const hashOf = value => hash(unsignedOf(value));
const withdrawn = { body: { reason: 'withdrawn' } };
const peerAbort = (sequence, extra = {}) => packet(sequence, 'abort', buyer, { ...withdrawn, ...extra });

const deadlineOf = record => record.session.awaitingSince + record.session.timeoutMs;
const good = (verifiedAt, type = 'abort') => ({ authenticated: true, reflected: false, peerAbort: type === 'abort', abortWellFormed: true, firstReadVerdict: 'pass', verifiedAt });

// The locked reader of the timer, over the same saved row and record.
const viewOf = (row, record) => ({
  record: structuredClone(record), timeoutMs: T, issuedAt: row.entry?.issuedAt, commitmentWork: false,
  proposalId: row.proposalId ?? null, heldAbort: row.heldAbort, preStopDeadline: row.preStopDeadline, numberFloor: () => 0,
  envelope: value => { const { unsigned, messageHash } = parseTurnPacket(value); return { ...unsigned, messageHash }; },
  waiting: row.staged.filter(item => item.kind === 'turn').map(value => parseTurnPacket(value).unsigned.sequence),
  firstSubmitted: id => row.submissions[id] ?? null, firstArrival: id => row.arrivals?.[id] ?? null,
  firstRead: id => row.first[id] ?? null, proofFor: id => row.proofs[id] ?? null,
  mayConfirmReply: id => row.first[id]?.verdict === 'pass', mayRetry: () => true,
});

// One talk with an open channel. The lifecycle stand-in keeps the rules that matter here: a confirmation and a
// buyer turn start the next wait at save time, and an applied stop ends the session.
function world({ B = A + 600_000 } = {}) {
  const w = { at: A, receipts: [], consumed: [], proven: [], proposals: 0, aborts: 0, sent: [], decoding: null, rejectTurn: false, failSave: null, failApply: 0, afterSave: null, reread: null, readAt: null, receiptAt: null };
  w.row = { ...initial(), B, channelId, openings: { buyer: opening('buyer'), seller: opening('seller') }, peerOpening: { key: 'c'.repeat(64), algorithm: 'ed25519' },
    entry: { unsigned: { expiresAt: A + T } }, submissions: {}, proofs: {}, first: {}, staged: [], evidence: [], contradictions: [], processedMessages: [] };
  w.record = { revision: 0, role: 'seller', jobId, channelId, outbox: [], session: { status: 'open', timeoutMs: T, startedAt: A, awaitingSince: A } };
  const { session } = w.record;
  const answer = () => ({ status: 'ready', record: structuredClone(w.record) });
  const confirm = packetId => {
    const entry = w.record.outbox.find(item => item.packet.packetId === packetId);
    entry.state = 'acknowledged';
    if (unsignedOf(entry.packet).type === 'abort') session.status = 'aborted';
    else session.awaitingSince = w.at;
  };
  const client = {
    async applySavedProof(_id, packetId) {
      if (w.failApply > 0) { w.failApply--; return { status: 'unavailable' }; }
      w.proven.push(packetId);
      confirm(packetId);
      return answer();
    },
    async receive(value) {
      if (value.kind === 'agreement-proposal') { w.proposals++; return w.refuseProposal?.() ?? answer(); }
      if (w.invalidTurn) {
        const { sequence, refs } = unsignedOf(value);
        const own = w.record.outbox.find(item => unsignedOf(item.packet).sequence === refs?.repliesTo);
        if (own) confirm(own.packet.packetId);
        w.record.wrongMessage = { sequence, messageHash: hashOf(value) };
        w.record.draft = { sequence: 102, type: 'abort', body: { reason: 'invalid-message' } };
        return { ...answer(), status: 'rejected' };
      }
      if (w.rejectTurn) return { status: 'rejected', reason: 'other' };
      const { sequence, type, refs } = unsignedOf(value);
      if (!w.consumed.includes(sequence)) w.consumed.push(sequence);
      const entry = w.record.outbox.find(item => unsignedOf(item.packet).sequence === refs?.repliesTo);
      if (entry && ['pending', 'indeterminate'].includes(entry.state)) confirm(entry.packet.packetId);
      if (type === 'abort') session.status = 'aborted';
      else session.awaitingSince = w.at;
      return answer();
    },
    async sendAbort() { w.aborts++; return { status: 'ready' }; },
    async resumeOutbox() { w.sent.push('resumed'); return { status: 'ready' }; },
  };
  let talk = {
    withJob: async (_id, run) => run(),
    load: async () => ({ status: 'ok', record: structuredClone(w.row) }),
    async compareAndSwap(_role, _id, expected, next) {
      if (expected !== w.row.revision || w.failSave?.(next)) return { status: 'stale' };
      w.row = structuredClone(next);
      w.afterSave?.(next);
      return { status: 'written', record: structuredClone(next) };
    },
  };
  w.restart = () => {
    talk = { ...talk };
    w.worker = createTalkWorker({
      talk, lifecycle: { load: async () => ({ status: 'ok', record: structuredClone(w.record) }) },
      relay: { join: async () => w.joined ?? { status: 'waiting' }, received: async (_id, sequence) => { if (!w.receipts.includes(sequence)) w.receipts.push(sequence); } },
      directAgreement: async () => { w.decoding?.(); return w.decodeRefusal ?? { kind: 'agreement-proposal', plan: { draft: { generatedAt: w.generatedAt === undefined ? w.at : w.generatedAt } } }; },
      createLifecycleClient: () => client, talkAllowed: () => true, maySellerSign: async () => null, verifyOpening: async () => w.checkOpening?.() ?? null,
      verifyReceipt: async (_row, _record, input) => ({ verdict: 'pass', channelId, receiver: seller, sequence: input.sequence, messageHash: input.messageHash, verifiedAt: w.receiptAt === null ? w.at : w.receiptAt }),
      verifyTurn: async (_row, _record, value, parsed) => {
        return w.reread?.(value) ?? good(w.readAt ?? w.at, parsed.unsigned.type);
      },
      verifyAgreementContribution: async () => true, mayCosign: async () => true,
      deadlineOf: record => w.deadline ?? deadlineOf(record),
      now: () => w.at, wall: () => w.at, elapsed: () => w.at - A, startWall: A, setTimer: () => ({}), clearTimer: () => {}, onError: () => {},
    }).value;
  };
  w.restart();
  w.own = (sequence, type, { sentAt = null, queuedAt = w.at, reason, proofAt = null } = {}) => {
    const value = packet(sequence, type, seller, reason ? { body: { reason } } : {});
    w.record.outbox.push({ packet: value, state: sentAt === null ? 'pending' : 'indeterminate', queuedAt });
    if (sentAt !== null) w.row.submissions[value.packetId] = sentAt;
    if (proofAt !== null) w.row.proofs[value.packetId] = { disposition: 'acknowledged', verifiedAt: proofAt };
    return value;
  };
  w.hold = (value, verifiedAt) => {
    w.row.stopped = true;
    w.row.heldAbort = value;
    w.row.first[hashOf(value)] = { verdict: 'pass', verifiedAt, sequence: unsignedOf(value).sequence, repliesTo: null };
  };
  w.turn = value => w.worker.ingest(jobId, { kind: 'turn', packet: value });
  w.receipt = value => w.worker.ingest(jobId, { kind: 'receipt', sequence: unsignedOf(value).sequence, messageHash: hashOf(value) });
  w.retry = () => w.worker.retryRound(jobId, { retry: () => ({ ok: true }) });
  w.open = () => w.worker.open(jobId);
  w.propose = (observedAt = w.at) => w.worker.ingest(jobId, { kind: 'propose', bytes: 'plan', observedAt });
  // Our accept is confirmed, so the buyer owes its proposal by A + T.
  w.accepted = () => {
    w.own(2, 'accept', { sentAt: A });
    w.record.outbox[0].state = 'acknowledged';
    session.status = 'accepted';
  };
  w.timer = () => createTalkScheduler({
    jobId, talk, withJob: talk.withJob, readLocked: row => viewOf(row, w.record), deadlineOf, applySavedProof: client.applySavedProof,
    async receive(value) {
      const result = await client.receive(value);
      if (result.status !== 'ready') return result;
      w.row.staged = w.row.staged.filter(item => item.packetId !== value.packetId);
      if (w.row.heldAbort?.packetId === value.packetId) delete w.row.heldAbort;
      return result;
    },
    withSubmission: (row, id, at) => ({ ...row, submissions: { ...row.submissions, [id]: at } }),
    attempt: async value => { w.sent.push(value.packetId); return { status: 'indeterminate' }; },
    wall: () => w.at, startWall: w.at, elapsed: () => 0, signal: new AbortController().signal,
    setTimer: () => ({}), clearTimer: () => {}, onError: () => {},
  }).value;
  return w;
}
const uncredited = (w, cause) => {
  assert.equal(w.row.terminalCause, cause);
  assert.deepEqual(w.consumed, []);
  assert.deepEqual(w.receipts, []);
};
const once = check => { let left = 1; return next => check(next) && left-- > 0; };
const ending = next => next.terminalCause !== undefined;

test('an expired invalid-message stop wins over a peer abort that crosses our unsent counter', async () => {
  const w = world();
  w.own(2, 'counter', { queuedAt: A + 5_000 });
  w.own(102, 'abort', { sentAt: A, queuedAt: A, reason: 'invalid-message' });
  w.row.preStopDeadline = A + 1_000;
  w.at = A + 1_001;
  assert.equal((await w.turn(peerAbort(3))).code, 'timeout');
  uncredited(w, 'timeout');
  assert.equal(w.row.stopped, true);
});

test('an expired invalid-message stop saves timeout when an offer arrives while our sent counter still waits', async () => {
  const w = world();
  w.own(2, 'counter', { sentAt: A + 5_000, queuedAt: A });
  w.own(102, 'abort', { sentAt: A, queuedAt: A, reason: 'invalid-message' });
  w.row.preStopDeadline = A + 1_000;
  w.at = A + 1_001;
  assert.equal((await w.turn(packet(3, 'offer', buyer))).code, 'timeout');
  uncredited(w, 'timeout');
  assert.equal(w.row.staged.length, 0);
});

test('an expired invalid-message stop saves timeout when a peer abort arrives while our sent counter still waits', async () => {
  const w = world();
  w.own(2, 'counter', { sentAt: A + 5_000, queuedAt: A });
  w.own(102, 'abort', { sentAt: A, queuedAt: A, reason: 'invalid-message' });
  w.row.preStopDeadline = A + 1_000;
  w.at = A + 1_001;
  const abort3 = peerAbort(3);
  assert.equal((await w.turn(abort3)).code, 'timeout');
  uncredited(w, 'timeout');
  assert.deepEqual(w.row.heldAbort, abort3);
});

test('a peer abort staged after the limit of our turn gets no credit once the lower held abort is dropped', async () => {
  const w = world();
  w.own(4, 'counter', { sentAt: A });
  const abort2 = peerAbort(2);
  w.hold(abort2, A + 10);
  w.reread = value => (value.packetId === abort2.packetId ? { authenticated: false, reflected: false } : null);
  w.at = A + T + 1;
  assert.equal((await w.turn(peerAbort(3))).code, 'dropped');
  w.restart();
  assert.equal((await w.retry()).code, 'channel-failure');
  uncredited(w, 'channel-failure');
});

test('a late held abort that a lower abort moves to the staged messages keeps its missed limit', async () => {
  const w = world();
  w.own(2, 'counter', { sentAt: A, proofAt: A + 40 });
  w.own(6, 'counter', { sentAt: A });
  w.at = A + T + 1;
  w.failApply = 2;
  assert.equal((await w.turn(peerAbort(5))).code, 'store');
  w.readAt = A + 10;
  const abort3 = peerAbort(3);
  assert.equal((await w.turn(abort3)).code, 'store');
  w.reread = value => (value.packetId === abort3.packetId ? { authenticated: false, reflected: false } : null);
  await w.retry();
  await w.retry();
  uncredited(w, 'channel-failure');
});

test('an abort whose check finished before B is taken after B, also when saving the cause fails once', async () => {
  for (const follow of ['retry', 'open', 'receipt']) {
    const w = world({ B: A + 30_000 });
    const own2 = w.own(2, 'counter', { sentAt: A, proofAt: A + 40 });
    w.at = w.row.B - 1;
    w.afterSave = () => { w.at = w.row.B + 1; };
    w.failSave = once(ending);
    const abort3 = peerAbort(3);
    assert.equal((await w.turn(abort3)).code, 'store');
    assert.equal(w.row.first[hashOf(abort3)].verifiedAt, w.row.B - 1);
    w.restart();
    await (follow === 'receipt' ? w.receipt(own2) : w[follow]());
    assert.equal(w.row.terminalCause, 'aborted', follow);
    assert.deepEqual([w.consumed, w.receipts], [[3], []], 'taken, but no receipt leaves after B');
    assert.deepEqual(w.proven, [own2.packetId], 'the timely proof is applied before the stop');
  }
});

test('a peer abort that confirms our counter in time gets no credit after an earlier stop limit', async () => {
  const w = world();
  w.own(2, 'counter', { sentAt: A });
  w.own(102, 'abort', { sentAt: A, reason: 'invalid-message' });
  w.row.preStopDeadline = A + 1_000;
  w.at = A + 5_000;
  assert.equal((await w.turn(peerAbort(3, { refs: { repliesTo: 2 } }))).code, 'timeout');
  uncredited(w, 'timeout');
});

test('a receipt read after an earlier stop limit neither releases a held abort nor undoes the end', async () => {
  const w = world();
  const own2 = w.own(2, 'counter', { sentAt: A });
  w.own(102, 'abort', { sentAt: A, reason: 'invalid-message' });
  w.row.preStopDeadline = A + 1_000;
  w.at = A + 500;
  assert.equal((await w.turn(peerAbort(3))).value.action, 'held-abort');
  assert.equal(w.row.terminalCause, undefined);
  w.at = A + 1_001;
  assert.equal((await w.receipt(own2)).code, 'timeout');
  uncredited(w, 'timeout');
});

test('a stop proof read after the limit of our lower turn does not turn a plain expiry into a crossing', async () => {
  const w = world();
  w.own(2, 'counter', { sentAt: A });
  const stop = w.own(102, 'abort', { sentAt: A + 20_000, reason: 'withdrawn' });
  w.at = A + T + 1;
  assert.equal((await w.receipt(stop)).code, 'timeout');
  uncredited(w, 'timeout');
});

test('a late receipt saves the end it finds, and a late receipt within a running wait saves none', async () => {
  for (const type of ['offer', 'counter', 'accept']) {
    const w = world();
    const own = w.own(2, type, { sentAt: A });
    w.at = A + T + 1;
    w.afterSave = next => assert.equal(next.terminalCause, 'timeout', 'the receipt and the end share one save');
    assert.equal((await w.receipt(own)).code, 'timeout');
    uncredited(w, 'timeout');
    assert.equal(w.row.evidence.length, 1);
  }
  const w = world();
  const own = w.own(2, 'counter', { sentAt: A });
  w.receiptAt = A - 1;
  w.at = A + 10;
  assert.equal((await w.receipt(own)).code, 'timeout');
  assert.equal(w.row.terminalCause, undefined);
});

test('a late receipt lets a waiting timely proof go first and then saves the end', async () => {
  const w = world();
  const own2 = w.own(2, 'counter', { sentAt: A, proofAt: A + 40 });
  const own6 = w.own(6, 'counter', { sentAt: A });
  w.at = A + T + 1;
  assert.equal((await w.receipt(own6)).code, 'timeout');
  assert.deepEqual(w.proven, [own2.packetId]);
  uncredited(w, 'timeout');
});

test('a reply read in time and saved after the limit of our counter confirms it and is credited', async () => {
  const w = world();
  w.own(2, 'counter', { sentAt: A });
  w.at = A + T;
  w.afterSave = () => { w.at = A + T + 1; };
  assert.equal((await w.turn(packet(3, 'counter', buyer, { refs: { repliesTo: 2 } }))).value.action, 'consumed');
  assert.equal(w.row.terminalCause, undefined);
  assert.deepEqual([w.consumed, w.receipts], [[3], [3]]);
});

test('an expired entry saves its end before open answers', async () => {
  for (const [B, limit, cause] of [[A + 600_000, A + T, 'timeout'], [A + T - 1, A + T - 1, 'late']]) {
    const w = world({ B });
    delete w.row.channelId;
    delete w.row.openings;
    w.at = limit;
    assert.equal((await w.open()).value.status, 'waiting');
    assert.equal(w.row.terminalCause, undefined);
    w.at = limit + 1;
    assert.equal((await w.open()).code, cause);
    assert.equal(w.row.terminalCause, cause);
  }
});

test('a proposal behind an expired accept saves the end and stays evidence', async () => {
  const w = world();
  w.own(2, 'accept', { sentAt: A });
  w.at = A + T + 1;
  assert.equal((await w.worker.ingest(jobId, { kind: 'propose', bytes: 'plan', observedAt: w.at })).code, 'timeout');
  uncredited(w, 'timeout');
  // The bytes of a proposal are staged before they are decoded, and the store keeps them.
  assert.deepEqual(w.row.staged, [{ kind: 'propose', label: planId, bytes: 'plan', arrivedAt: w.at }]);
  assert.deepEqual([w.row.proposalId, w.row.first[planId], w.row.arrivals?.[planId]], [undefined, undefined, undefined]);
  assert.deepEqual(w.row.evidence, [{ kind: 'propose', packetId: planId, bytes: 'plan' }]);
  assert.equal(w.proposals, 0);
});

test('a proposal is judged by the earliest of our accept, its first arrival plus T and B', async () => {
  const propose = (w, observedAt) => w.worker.ingest(jobId, { kind: 'propose', bytes: 'plan', observedAt });
  for (const [name, B, proofAt, arrival, cause] of [
    ['our accept ends before B', A + T + 10, null, A + T - 1, 'timeout'],
    ['the arrival wait ends before B', A + 600_000, A + 40, A + 50, 'timeout'],
    ['B ends both', A + T - 10, null, A + 50, 'late'],
  ]) {
    const w = world({ B });
    w.own(2, 'accept', { sentAt: A, proofAt });
    w.at = Math.min(B, arrival + T) + 1;
    w.failSave = once(ending);
    assert.equal((await propose(w, arrival)).code, 'store', name);
    assert.equal((await propose(w, w.at)).code, cause, name);
    uncredited(w, cause);
  }
});

test('an end kept with an earlier message stays when a proposal or a peer abort follows', async () => {
  for (const follow of [
    w => w.worker.ingest(jobId, { kind: 'propose', bytes: 'plan', observedAt: w.at }),
    w => w.turn(peerAbort(5)),
  ]) {
    const w = world();
    w.own(2, 'counter', { sentAt: A, proofAt: A + 40 });
    w.own(6, 'counter', { sentAt: A });
    w.at = A + T + 1;
    w.failApply = 1;
    assert.equal((await w.turn(packet(3, 'offer', buyer))).code, 'store');
    assert.equal(w.row.terminalCause, undefined);
    w.restart();
    assert.equal((await follow(w)).code, 'timeout');
    uncredited(w, 'timeout');
  }
});

test('a contradiction found after the wait saves its end at once and sends no stop', async () => {
  const w = world();
  assert.equal((await w.turn(packet(5, 'offer', buyer))).value.action, 'consumed');
  w.at = A + T + 1;
  w.afterSave = next => { if (next.evidence.length) assert.equal(next.terminalCause, 'timeout'); };
  assert.equal((await w.turn(packet(5, 'counter', buyer))).code, 'timeout');
  assert.equal(w.row.terminalCause, 'timeout');
  assert.deepEqual([w.row.contradictions.length, w.row.evidence.map(({ kind, code }) => [kind, code])], [0, [['late-contradiction', 'number_conflict']]]);
  assert.equal(w.aborts, 0);
});

test('a message after the limit of a talk that the lifecycle ended is evidence and rewrites nothing', async () => {
  for (const value of [packet(7, 'offer', buyer), peerAbort(7)]) {
    const w = world();
    w.record.session.status = 'rejected';
    w.at = A + T + 1;
    assert.deepEqual(await w.turn(value), { ok: true, value: { action: 'evidence-only' } });
    uncredited(w, undefined);
  }
});

test('the same abort delivered again after B keeps the credit of its first save, and no receipt leaves after B', async () => {
  const w = world({ B: A + 30_000 });
  w.own(2, 'counter', { sentAt: A, proofAt: A + 40 });
  w.at = A + 100;
  w.failApply = 1;
  const abort3 = peerAbort(3);
  assert.equal((await w.turn(abort3)).code, 'store');
  w.at = w.row.B + 1;
  w.restart();
  await w.turn(abort3);
  assert.equal(w.row.terminalCause, 'aborted');
  assert.deepEqual([w.consumed, w.receipts], [[3], []]);
});

// The table: our counter 4, our invalid-message stop 104 with the earlier limit, two buyer aborts, the receipt for 4,
// and a clock that passes one limit after the other.
const STOP_LIMIT = A + 10_000;

/** The rules in their simplest form: each event is handled at once, no save fails, and the end is looked up again each time. */
function reference(order, { B, ticks, sent, wakeAfter = -1, insideOf = -1 }) {
  const seen = { cause: undefined, consumed: [], receipts: 0, made: [] };
  let at = A, since = A, own = null, stop = null, held = [];
  const waitsFor = () => {
    const open = [own && !own.proven ? { until: own.until, turn: true } : null, stop ? { until: stop } : null].filter(Boolean);
    return open.sort((x, y) => x.until - y.until)[0] ?? { until: since + T, answer: true };
  };
  const passed = () => at > Math.min(B, waitsFor().until);
  const look = () => {
    if (seen.cause !== undefined || !passed()) return;
    const { until, turn } = waitsFor();
    seen.cause = turn && held.length ? 'channel-failure' : (B < until ? 'late' : 'timeout');
  };
  const take = index => {
    held.sort((x, y) => x - y);
    if (seen.cause !== undefined || !held.length || (own?.sent && !own.proven && held[0] > 4)) return;
    seen.consumed.push(held[0]);
    // A receipt leaves by the present clock, and none after B.
    if ((index === insideOf ? ticks[Number(order[index + 1].slice(4)) - 1] : at) <= B) seen.receipts++;
    seen.cause = 'aborted';
  };
  order.forEach((event, index) => {
    const live = seen.cause === undefined && !passed();
    if (event.startsWith('tick')) at = ticks[Number(event.slice(4)) - 1];
    else if (event === 'own') { if (live) { own = { until: Math.max(since, at) + T, sent, proven: false }; seen.made.push(event); } }
    else if (event === 'stop') { if (live && at <= STOP_LIMIT) { stop = STOP_LIMIT; seen.made.push(event); } }
    else if (event === 'proof') { if (own) { look(); if (seen.cause === undefined && !own.proven) { own.proven = true; since = at; take(index); } } }
    else { held.push(Number(event.slice(5))); look(); take(index); }
    if (index === wakeAfter && !waitsFor().answer) look();
  });
  if (!waitsFor().answer) look();
  return seen;
}

async function runTable(order, setup, expected, { failAt = -1, failSave = 0, wakeAfter = -1, insideOf = -1 } = {}) {
  const w = world({ B: setup.B });
  const made = new Set(expected.made);
  let own = null;
  const advance = name => { w.at = setup.ticks[Number(name.slice(4)) - 1]; };
  const deliver = async name => {
    if (name === 'proof') return own ? w.receipt(own) : null;
    return w.turn(peerAbort(Number(name.slice(5))));
  };
  for (const [index, name] of order.entries()) {
    if (name.startsWith('tick')) { if (index !== insideOf + 1 || insideOf < 0) advance(name); }
    else if (name === 'own') { if (made.has(name)) own = w.own(4, 'counter', { sentAt: setup.sent ? w.at : null }); }
    else if (name === 'stop') { if (made.has(name)) { w.own(104, 'abort', { sentAt: w.at, reason: 'invalid-message' }); w.row.preStopDeadline = STOP_LIMIT; } }
    else {
      // The clock passes the next limit after the check has finished and before the message is saved.
      if (index === insideOf) w.reread = () => { w.reread = null; const checked = good(w.at); advance(order[index + 1]); return checked; };
      let failed = false, saves = 0;
      if (index === failAt) w.failSave = () => { const now = !failed && saves++ === failSave; failed ||= now; return now; };
      let result = await deliver(name);
      w.failSave = null;
      if (failed) {
        assert.equal(result.code, 'store');
        w.restart();
        result = await deliver(name);
      }
      const ended = w.row.terminalCause !== undefined;
      if (result && ['timeout', 'late', 'channel-failure'].includes(result.code)) assert.equal(ended, true, `${name} answered ${result.code} without a saved cause`);
      if (result?.value?.action === 'held-abort') assert.equal(ended, false, `${name} still held after the end`);
    }
    if (index === wakeAfter) { w.restart(); await (index % 2 ? w.open() : w.retry()); }
  }
  w.restart();
  await w.retry();
  return { cause: w.row.terminalCause, consumed: w.consumed, receipts: w.receipts.length };
}

function* orders(rest, picked = []) {
  if (!rest.length) yield picked;
  for (const [index, event] of rest.entries()) {
    // The clock only moves forward.
    if (event === 'tick2' && rest.includes('tick1')) continue;
    yield* orders([...rest.slice(0, index), ...rest.slice(index + 1)], [...picked, event]);
  }
}

for (const sent of [true, false]) {
  for (const [name, B, ticks] of [['before B', A + 600_000, [STOP_LIMIT + 1, A + 75_000]], ['cut by B', A + 40_000, [STOP_LIMIT + 1, A + 40_001]]]) {
    test(`every order of a ${sent ? 'sent' : 'waiting'} counter, our stop, two aborts, a receipt and the limits ${name} matches the plain rules`, async () => {
      const setup = { B, ticks, sent };
      const events = ['own', 'stop', 'abort5', 'abort3', ...(sent ? ['proof'] : []), 'tick1', 'tick2'];
      let count = 0;
      const causes = new Set();
      const compare = async (order, expected, twist, label) => {
        const { cause, consumed, receipts } = expected;
        assert.deepEqual(await runTable(order, setup, expected, twist), { cause, consumed, receipts }, `${label} ${JSON.stringify(twist)} for ${order.join(',')}`);
      };
      for (const order of orders(events)) {
        const expected = reference(order, setup);
        causes.add(expected.cause);
        await compare(order, expected, {}, 'plain');
        // One failed save and one restart. Their places move through every pair from order to order.
        const wakeAfter = Math.floor(count / order.length) % order.length;
        await compare(order, reference(order, { ...setup, wakeAfter }), { failAt: count % order.length, failSave: count % 3, wakeAfter }, 'fail and restart');
        const insideOf = order.findIndex((event, index) => event.startsWith('abort') && order[index + 1]?.startsWith('tick'));
        if (insideOf >= 0) {
          await compare(order, reference(order, { ...setup, insideOf }), { insideOf }, 'limit passes before the save');
        }
        count++;
      }
      assert.equal(count, sent ? 2520 : 360);
      for (const cause of ['aborted', 'channel-failure', 'timeout', ...(B < A + T ? ['late'] : [])]) assert.ok(causes.has(cause), cause);
    });
  }
}

// Three finishes of the same check, and a clock that is past the limit when the message is processed.
const LIMIT = A + T;
const AFTER = LIMIT + 5_000;
const planId = sha256Hex('plan');
const kinds = {
  turn: { send: w => w.turn(packet(3, 'offer', buyer)), taken: { consumed: [3], receipts: [3] } },
  stop: { send: w => w.turn(peerAbort(3)), taken: { consumed: [3], receipts: [3], cause: 'aborted' } },
  reply: { prepare: w => w.own(2, 'counter', { sentAt: A }), send: w => w.turn(packet(3, 'counter', buyer, { refs: { repliesTo: 2 } })), taken: { consumed: [3], receipts: [3] } },
  receipt: { prepare: w => { w.mine = w.own(2, 'counter', { sentAt: A }); }, send: w => w.receipt(w.mine), taken: { proven: ['p2-counter-s'] } },
  proposal: { prepare: w => w.accepted(), send: w => w.propose(LIMIT), taken: { proposals: 1 } },
};
const outcome = ({ row, consumed, receipts, proven, proposals }) => ({ cause: row.terminalCause, consumed, receipts, proven, proposals });
const nothing = { cause: undefined, consumed: [], receipts: [], proven: [], proposals: 0 };

test('a restart after saving only proposal bytes cannot turn arrival into a timely check', async () => {
  const w = world();
  w.accepted();
  w.at = LIMIT;
  let decodes = 0;
  w.decoding = () => { decodes++; };
  w.afterSave = () => { w.afterSave = null; throw new Error('bytes saved'); };
  await assert.rejects(w.propose(), /bytes saved/);
  const bytes = [{ kind: 'propose', label: planId, bytes: 'plan', arrivedAt: LIMIT }];
  assert.deepEqual(w.row.staged, bytes);
  assert.deepEqual([decodes, w.row.first[planId], w.row.proposalId, w.row.arrivals?.[planId]], [0, undefined, undefined, undefined]);
  w.restart();
  w.at = AFTER;
  assert.equal((await w.propose()).code, 'timeout');
  assert.deepEqual(w.row.staged, bytes);
  assert.deepEqual(outcome(w), { ...nothing, cause: 'timeout' });
  assert.deepEqual(w.row.evidence, [{ kind: 'propose', packetId: planId, bytes: 'plan' }]);
});

async function processLater(kind, finish, restart) {
  const { prepare, send } = kinds[kind];
  const w = world();
  prepare?.(w);
  w.at = LIMIT;
  if (kind === 'proposal') {
    w.decoding = () => { w.decoding = null; w.at = finish ?? LIMIT; };
    w.afterSave = next => {
      if (!next.first?.[planId] && !next.terminalCause) return;
      if (finish > LIMIT) {
        assert.equal(next.terminalCause, 'timeout');
        assert.equal(next.first[planId], undefined);
        assert.deepEqual(next.evidence, [{ kind: 'propose', packetId: planId, bytes: 'plan' }]);
      } else assert.equal(next.first[planId].verifiedAt, LIMIT);
      w.afterSave = null;
      if (finish === undefined) delete w.row.first[planId].verifiedAt;
      w.at = AFTER;
      throw new Error('stop');
    };
    await assert.rejects(send(w), /stop/);
    if (restart) w.restart();
    await send(w);
    return w;
  }
  const pass = () => { w.at = AFTER; };
  w.reread = () => { w.reread = null; const checked = good(finish, kind === 'stop' ? 'abort' : 'offer'); pass(); return checked; };
  w.receiptAt = finish;
  if (kind === 'receipt') w.at = AFTER;
  if (!restart) await send(w);
  else {
    w.afterSave = () => { w.afterSave = null; throw new Error('crash'); };
    await assert.rejects(send(w), /crash/);
    w.restart();
    // No second delivery: what was saved is enough.
    await w.retry();
  }
  return w;
}

test('a message whose check finished exactly at the limit is taken after it, also after a restart', async () => {
  for (const kind of Object.keys(kinds)) {
    for (const restart of [false, true]) {
      const w = await processLater(kind, LIMIT, restart);
      const { cause, ...taken } = { ...nothing, ...kinds[kind].taken };
      assert.deepEqual(outcome(w), { cause, ...taken }, `${kind} restart=${restart}`);
    }
  }
});

test('a message whose check finished 1 ms after the limit ends the talk, also after a restart', async () => {
  for (const kind of Object.keys(kinds)) {
    for (const restart of [false, true]) {
      const w = await processLater(kind, LIMIT + 1, restart);
      assert.deepEqual(outcome(w), { ...nothing, cause: 'timeout' }, `${kind} restart=${restart}`);
    }
  }
});

test('a message without a readable finish is not in time, also after a restart', async () => {
  for (const kind of Object.keys(kinds)) {
    for (const restart of [false, true]) {
      const w = await processLater(kind, undefined, restart);
      assert.deepEqual(outcome(w), { ...nothing, cause: 'timeout' }, `${kind} restart=${restart}`);
    }
  }
});

test('while the wait still runs a turn without a finish is evidence, and a stop without a finish freezes the talk without credit', async () => {
  const w = world();
  w.at = A + 10;
  w.reread = () => good(undefined, 'offer');
  assert.deepEqual(await w.turn(packet(3, 'offer', buyer)), { ok: true, value: { action: 'evidence-only' } });
  assert.deepEqual([w.row.staged.length, w.row.evidence.length], [0, 1]);
  w.reread = () => good(undefined);
  assert.equal((await w.turn(peerAbort(5))).value.action, 'held-abort');
  assert.equal(w.row.stopped, true);
  uncredited(w, undefined);
  w.at = LIMIT + 1;
  w.restart();
  assert.equal((await w.retry()).code, 'timeout');
  uncredited(w, 'timeout');
});

test('a timely message that is processed after B is taken, and nothing is signed or sent', async () => {
  const afterB = w => { w.afterSave = () => { w.afterSave = null; w.at = w.row.B + 1; }; };
  for (const value of [packet(3, 'offer', buyer), peerAbort(3)]) {
    const w = world({ B: A + 30_000 });
    w.at = w.row.B;
    afterB(w);
    await w.turn(value);
    assert.deepEqual([w.consumed, w.receipts, w.aborts], [[3], [], 0]);
    await w.turn(value);
    assert.deepEqual(w.receipts, [], 'a repeated message gets no receipt either');
    await w.timer().retry();
    assert.deepEqual(w.sent, []);
  }
  // A timely contradiction ends the talk, but its stop would be late.
  const c = world({ B: A + 30_000 });
  await c.turn(packet(5, 'offer', buyer));
  c.at = c.row.B;
  c.reread = () => { c.reread = null; const checked = good(c.at, 'counter'); c.at++; return checked; };
  assert.equal((await c.turn(packet(5, 'counter', buyer))).code, 'number_conflict');
  assert.deepEqual([c.row.terminalCause, c.aborts], ['channel-failure', 0]);
  const slow = world({ B: A + 30_000 });
  await slow.turn(packet(5, 'offer', buyer));
  slow.at = slow.row.B;
  afterB(slow);
  await slow.turn(packet(5, 'counter', buyer));
  assert.deepEqual([slow.row.terminalCause, slow.aborts], ['channel-failure', 0], 'the clock is read again before the stop');
  // A timely proposal never reaches the signer after its own limit or B.
  for (const [B, arrival, cause] of [[A + 600_000, A + 10, 'timeout'], [A + T - 10, A + 20, 'late']]) {
    const w = world({ B });
    w.accepted();
    w.at = arrival;
    w.generatedAt = Math.min(arrival, B - T - 30_000);
    w.afterSave = () => { w.afterSave = null; w.at = Math.min(B, arrival + T) + 1; };
    assert.equal((await w.propose()).code, cause);
    assert.deepEqual(outcome(w), { ...nothing, cause });
  }
  // A stale proposal cannot extend the prior wait.
  for (const delta of [0, 1]) {
    const w = world();
    w.accepted();
    w.at = A + 10;
    w.generatedAt = w.at - 600_001;
    w.refuseProposal = () => { w.at = LIMIT + delta; return { status: 'indeterminate', reason: 'clock' }; };
    assert.deepEqual(await w.propose(), { ok: false, code: 'indeterminate', reason: 'clock' });
    assert.equal(w.row.preStopDeadline, undefined);
    assert.equal(w.row.proposalId, undefined);
    w.restart();
    await w.timer().check();
    assert.equal(w.row.terminalCause, delta ? 'timeout' : undefined);
    assert.deepEqual([w.sent, w.aborts, w.receipts], [[], 0, []]);
  }
});

test('a proposal must come by the end of the accept wait, then its first arrival plus T and B apply', async () => {
  // It arrived in time, but its check finished later.
  const slow = world();
  slow.accepted();
  slow.at = LIMIT - 1;
  slow.decoding = () => { slow.at = LIMIT + 1; };
  assert.equal((await slow.propose()).code, 'timeout');
  assert.deepEqual([slow.row.terminalCause, slow.proposals, slow.row.evidence.length], ['timeout', 0, 1]);
  // It arrived 1 ms after the accept wait.
  const late = world();
  late.accepted();
  late.at = LIMIT + 1;
  assert.equal((await late.propose()).code, 'timeout');
  assert.deepEqual([late.row.terminalCause, late.proposals], ['timeout', 0]);
  // A saved arrival alone ends the talk: our accept was confirmed later than the proposal came.
  for (const follow of ['turn', 'timer']) {
    for (const [at, cause] of [[A + 10_000 + T, undefined], [A + 10_001 + T, 'timeout']]) {
      const w = world();
      w.accepted();
      w.record.session.awaitingSince = A + 50_000;
      Object.assign(w.row, { proposalId: planId, arrivals: { [planId]: A + 10_000 }, first: { [planId]: { verdict: 'pass', verifiedAt: A + 10_000 } } });
      w.at = at;
      await (follow === 'timer' ? w.timer().check() : w.turn(packet(3, 'offer', buyer)));
      assert.equal(w.row.terminalCause, cause, `${follow} ${at - A}`);
      if (cause) assert.deepEqual(w.consumed, []);
    }
  }
});

test('an end that has come is saved before a proposal is held for unreadable facts, and waiting proof goes first', async () => {
  const w = world();
  w.accepted();
  w.generatedAt = null;
  w.at = LIMIT + 1;
  assert.equal((await w.propose()).code, 'timeout');
  assert.equal(w.row.terminalCause, 'timeout');
  const open = world();
  open.accepted();
  open.generatedAt = null;
  assert.equal((await open.propose()).code, 'invalid');
  assert.equal(open.row.terminalCause, undefined);
  const p = world();
  const own2 = p.own(2, 'accept', { sentAt: A, proofAt: A + 40 });
  p.own(102, 'abort', { sentAt: A, reason: 'invalid-message' });
  p.row.preStopDeadline = A + 1_000;
  p.at = A + 1_001;
  p.afterSave = next => { if (next.evidence.length) assert.equal(next.terminalCause, 'timeout', 'one save'); };
  assert.equal((await p.propose()).code, 'timeout');
  assert.deepEqual([p.proven, p.row.evidence.length], [[own2.packetId], 1]);
});

test('only a proof that came in time can move the wait for the answer', async () => {
  // Our turn was sent at A + 5 s, so its proof counts up to A + T + 5 s.
  for (const [proofAt, until] of [[A + T + 5_000, A + T + 5_000], [A + T + 5_001, A + T]]) {
    const w = world();
    w.own(2, 'counter', { sentAt: A + 5_000, proofAt });
    w.record.outbox[0].state = 'acknowledged';
    const end = waitEnd({ row: w.row, record: w.record, pending: [], now: A + T + 5_001, deadlineOf });
    assert.deepEqual([end.until, end.ended], [until, true]);
  }
});

test('the clock is read again after the opening check, and an opening that passed it too late is not saved', async () => {
  for (const [finish, code] of [[LIMIT, 'proof'], [LIMIT + 1, 'timeout']]) {
    const w = world();
    delete w.row.channelId;
    delete w.row.openings;
    w.joined = { status: 'ready', buyerOpening: opening('buyer'), sellerOpening: opening('seller') };
    w.checkOpening = () => { w.at = finish; return { ok: false, code: 'proof' }; };
    assert.equal((await w.open()).code, code);
    assert.equal(w.row.terminalCause, code === 'timeout' ? 'timeout' : undefined);
  }
});

test('an end kept with a message is a saved end for the closing mark too', async () => {
  const w = world();
  w.accepted();
  Object.assign(w.record, { agreement: { finalized: true }, agreementProposal: { arrivedAt: A, packet: { packetId: planId } } });
  w.row.first.kept = { verdict: 'pass', verifiedAt: A + 20, end: { until: A + 10, cause: 'timeout' } };
  w.at = A + 30;
  assert.equal((await w.worker.markClosed(jobId)).code, 'timeout');
  assert.deepEqual([w.row.terminalCause, w.row.closedAt], ['timeout', undefined]);
});

// A second buyer message with a used number, a lower number that comes too late in the order, and a receipt for other bytes.
const contradictions = {
  number_conflict: w => w.turn(packet(5, 'counter', buyer)),
  order_conflict: w => w.turn(packet(3, 'offer', buyer)),
  receipt: w => w.worker.ingest(jobId, { kind: 'receipt', sequence: 2, messageHash: hash('other') }),
};
async function contradicted(finish, at, name) {
  const w = world();
  w.own(2, 'counter', { sentAt: A });
  w.record.outbox[0].state = 'acknowledged';
  assert.equal((await w.turn(packet(5, 'offer', buyer))).value.action, 'consumed');
  w.reread = () => good(finish, 'offer');
  w.receiptAt = finish;
  w.at = at;
  w.send = () => contradictions[name](w);
  return w;
}

test('a contradiction whose check finished in time ends the talk as a channel failure, also when it is processed later', async () => {
  for (const name of Object.keys(contradictions)) {
    for (const at of [LIMIT, AFTER]) {
      const w = await contradicted(LIMIT, at, name);
      assert.equal((await w.send()).code, name === 'receipt' ? 'number_conflict' : name);
      assert.equal(w.row.terminalCause, 'channel-failure', `${name} ${at - LIMIT}`);
      assert.deepEqual([w.row.contradictions.length, w.aborts], [1, at === LIMIT ? 1 : 0]);
    }
  }
});

test('a contradiction after the limit ends with timeout and stays evidence, in one save that can be repeated', async () => {
  for (const name of Object.keys(contradictions)) {
    for (const finish of [LIMIT + 1, undefined]) {
      const w = await contradicted(finish, AFTER, name);
      const before = structuredClone(w.row);
      w.failSave = () => true;
      assert.equal((await w.send()).code, 'store');
      assert.deepEqual(w.row, before, 'a failed save keeps neither the end nor the proof');
      w.failSave = null;
      w.restart();
      w.afterSave = next => assert.deepEqual([next.terminalCause, next.evidence.length], ['timeout', 1]);
      assert.equal((await w.send()).code, 'timeout');
      assert.deepEqual([w.row.contradictions.length, w.aborts, w.receipts], [0, 0, [5]]);
      const [{ kind, proofs }] = w.row.evidence;
      assert.deepEqual([kind, proofs.length], ['late-contradiction', 2]);
    }
  }
});

test('a late contradiction neither hides a waiting timely proof nor a waiting timely stop', async () => {
  const p = await contradicted(LIMIT + 1, AFTER, 'number_conflict');
  const own6 = p.own(6, 'counter', { sentAt: A, proofAt: A + 40 });
  p.own(8, 'counter', { sentAt: A });
  assert.equal((await p.send()).code, 'timeout');
  assert.deepEqual([p.proven, p.row.evidence.length], [[own6.packetId], 1]);
  const s = await contradicted(undefined, AFTER, 'number_conflict');
  s.hold(peerAbort(7), LIMIT);
  s.row.B = AFTER - 1;
  s.reread = value => (value.packetId.startsWith('p7') ? good(LIMIT) : good(undefined, 'counter'));
  await s.send();
  assert.deepEqual([s.row.terminalCause, s.consumed, s.row.evidence.length], ['aborted', [5, 7], 1]);
});

// The timer and the worker look at the same saved state.
const states = {
  'a peer stop that crosses our expired counter': [w => { w.own(2, 'counter', { sentAt: A }); w.hold(peerAbort(3), A + 10); }, LIMIT, 'channel-failure'],
  'our proven stop over our expired counter': [w => { w.own(2, 'counter', { sentAt: A }); w.own(102, 'abort', { sentAt: A, reason: 'withdrawn', proofAt: A + 20 }); }, LIMIT, 'channel-failure'],
  'a stop of ours that was proven too late': [w => { w.own(2, 'counter', { sentAt: A }); w.own(102, 'abort', { sentAt: A + 10, reason: 'withdrawn', proofAt: LIMIT + 1 }); }, LIMIT, 'timeout'],
  'an expired invalid-message stop below which a counter and a peer stop wait': [w => {
    w.own(2, 'counter', { sentAt: A + 5_000, queuedAt: A });
    w.own(102, 'abort', { sentAt: A, queuedAt: A, reason: 'invalid-message' });
    w.row.preStopDeadline = A + 1_000;
    w.hold(peerAbort(3), A + 10);
  }, A + 1_000, 'timeout'],
  'silence after our counter': [w => { w.own(2, 'counter', { sentAt: A }); }, LIMIT, 'timeout'],
  'silence while the buyer owes an answer': [() => {}, LIMIT, 'timeout'],
  'silence up to B': [w => { w.row.B = LIMIT - 10; }, LIMIT - 10, 'late'],
  'a timely offer below our expired stop': [w => {
    w.own(102, 'abort', { sentAt: A, reason: 'withdrawn' });
    const offer = packet(3, 'offer', buyer);
    w.row.staged.push(offer);
    w.row.first[hashOf(offer)] = { verdict: 'pass', verifiedAt: A + 10, sequence: 3, repliesTo: null };
  }, LIMIT, 'timeout', [3]],
};
async function endBy(side, prepare, at) {
  const w = world();
  prepare(w);
  w.at = at;
  if (side === 'timer') await w.timer().check();
  else if (w.record.outbox.length) await w.retry();
  // Silence reaches the worker with the next message.
  else await w.turn(packet(9, 'offer', buyer));
  return w;
}
for (const [name, [prepare, until, cause, consumed = []]] of Object.entries(states)) {
  test(`the timer and the worker give the same end for ${name}`, async () => {
    for (const side of ['timer', 'worker']) {
      assert.equal((await endBy(side, prepare, until)).row.terminalCause, undefined, `${side} at the limit`);
      const w = await endBy(side, prepare, until + 1);
      assert.deepEqual([w.row.terminalCause, w.row.stopped, w.consumed, w.row.lastClock],
        [cause, cause === 'channel-failure' || Boolean(w.row.heldAbort), consumed, until + 1], side);
    }
  });
}

test('the timer hands a timely message on before it saves the end, and saves the end once the message is refused', async () => {
  for (const refused of [false, true]) {
    const w = world();
    states['a timely offer below our expired stop'][0](w);
    w.rejectTurn = refused;
    w.at = LIMIT + 1;
    assert.equal((await w.timer().check()).code, 'negotiation.turn_late');
    assert.deepEqual([w.row.terminalCause, w.consumed], ['timeout', refused ? [] : [3]]);
  }
});

test('the clock rules and the shared end give the same moment and cause for every saved state', () => {
  const ownStates = {
    none: [], waiting: [[2, 'counter', {}]], sent: [[2, 'counter', { sentAt: A + 5 }]], accept: [[2, 'accept', { sentAt: A + 5 }]],
    proven: [[2, 'counter', { sentAt: A + 5, proofAt: A + 9 }]], stop: [[102, 'abort', { sentAt: A + 7, reason: 'withdrawn' }]],
    both: [[2, 'counter', { sentAt: A + 5 }], [102, 'abort', { sentAt: A + 3, reason: 'withdrawn' }]],
    provenBelow: [[2, 'counter', { sentAt: A + 5, proofAt: A + 9 }], [102, 'abort', { sentAt: A + 7, reason: 'withdrawn' }]],
    invalid: [[2, 'counter', { sentAt: A + 5 }], [102, 'abort', { sentAt: A + 3, reason: 'invalid-message' }]],
  };
  const proposals = { none: null, timely: A + 20, atLimit: LIMIT, late: LIMIT + 1, unreadable: null, saved: A + 20, savedOnly: null };
  const waits = { none: null, timely: A + 30, late: LIMIT + 1, unreadable: undefined };
  const ends = [A + 40_000, LIMIT - 1, LIMIT, LIMIT + 1, A + 5 + T, A + 600_000];
  const phases = ['open', 'accepted', 'draft'];
  let count = 0;
  const moments = new Set();
  for (const B of ends) for (const ownName of Object.keys(ownStates)) for (const proposal of Object.keys(proposals)) {
    for (const wait of Object.keys(waits)) for (const phase of phases) {
      const w = world({ B });
      const { row, record } = w;
      for (const [sequence, type, options] of ownStates[ownName]) w.own(sequence, type, { queuedAt: A + 2, ...options });
      row.preStopDeadline = A + 1_000;
      if (phase === 'accepted') record.session.status = 'accepted';
      if (phase === 'draft') Object.assign(record, { wrongMessage: { sequence: 3 }, draft: { type: 'abort', sequence: 107, body: { reason: 'invalid-message' } } });
      if (proposal !== 'none') {
        Object.assign(row, { proposalId: planId, arrivals: { [planId]: A + 15 } });
        row.first[planId] = { verdict: 'pass', verifiedAt: proposals[proposal] };
        if (proposal.startsWith('saved')) record.agreementProposal = { arrivedAt: A + 15, packet: { packetId: planId } };
      }
      if (wait !== 'none') {
        const value = packet(3, 'offer', buyer);
        row.staged.push(value);
        row.first[hashOf(value)] = { verdict: 'pass', verifiedAt: waits[wait], sequence: 3, repliesTo: null };
      }
      const plan = schedule(row, viewOf(row, record), deadlineOf);
      const end = waitEnd({ row, record, pending: pendingTurnsOf(record), now: A, deadlineOf });
      const label = [B - A, ownName, proposal, wait, phase].join(' ');
      assert.deepEqual([end.until, end.cause], [plan.until, plan.cause], label);
      moments.add(end.until - A);
      count++;
    }
  }
  assert.equal(count, 6 * 9 * 7 * 4 * 3);
  for (const moment of [1_000, 40_000, T - 1, T, T + 3, T + 5, T + 15, 600_000]) assert.ok(moments.has(moment), String(moment));
  // Before the openings: the entry's own limit, a tie with B and an entry that B cut short.
  const listingBytes = JSON.stringify({ pipeline: [{ kind: 'negotiate-rfq', parameters: { timeoutSec: T / 1000 } }] });
  for (const [B, cause] of [[A + 600_000, 'timeout'], [LIMIT, 'timeout'], [LIMIT - 1, 'late']]) {
    const row = { ...initial(), B, staged: [], submissions: {}, proofs: {}, first: {}, entry: { issuedAt: A, unsigned: { expiresAt: Math.min(LIMIT, B) } } };
    row.binding = { ...row.binding, listingBytes };
    const plan = schedule(row, viewOf(row, null), deadlineOf);
    const end = waitEnd({ row, record: null, pending: [], now: A, deadlineOf });
    assert.deepEqual([end.until, end.cause], [plan.until, plan.cause]);
    assert.deepEqual([end.until, end.cause], [Math.min(LIMIT, B), cause]);
  }
});

test('a decoder failure on accepted terms keeps the proposal available for another read', async () => {
  const w = world();
  w.accepted();
  w.decodeRefusal = {};
  assert.deepEqual(await w.propose(), { ok: false, code: 'indeterminate' });
  assert.deepEqual(w.row.staged, [{ kind: 'propose', label: planId, bytes: 'plan', arrivedAt: A }]);
  w.restart();
  w.decodeRefusal = { ok: false, code: 'unknown' };
  assert.deepEqual(await w.propose(), w.decodeRefusal);
  assert.equal(w.row.staged[0].verdict, undefined);
  w.decodeRefusal = { ok: false, code: 'agreement' };
  assert.deepEqual(await w.propose(), w.decodeRefusal);
  assert.equal(w.row.staged[0].verdict, 'agreement');
});

test('reading staged proposals requires the original bytes, label, arrival and a known verdict if present', () => {
  const raw = Buffer.from('proposal');
  const input = { kind: 'propose', label: sha256Hex(raw), bytes: raw.toString('base64url'), arrivedAt: A };
  const valid = item => validTalkShape({ ...initial(), staged: [item] });
  assert.ok(valid(input));
  for (const verdict of ['agreement', 'late', 'invalid']) assert.ok(valid({ ...input, verdict }));
  for (const change of [{ label: '' }, { label: 'a'.repeat(64) }, { bytes: '' }, { bytes: 42 }, { arrivedAt: -1 },
    { arrivedAt: 0.5 }, { verdict: 'unknown' }, { packetId: false }, { extra: true }]) {
    assert.equal(valid({ ...input, ...change }), false, JSON.stringify(change));
  }
  for (const key of ['label', 'bytes', 'arrivedAt']) {
    const damaged = { ...input, verdict: 'agreement' };
    delete damaged[key];
    assert.equal(valid(damaged), false, key);
  }
});

test('an accepted talk retains an agreement refusal without moving the original wait', async () => {
  const w = world({ B: A + 100_000 });
  w.accepted();
  w.record.session.awaitingSince = A + 20_000;
  w.at = A + 65_000;
  const before = structuredClone(w.record);
  w.decodeRefusal = { ok: false, code: 'agreement' };
  let ends = 0, decodes = 0;
  w.decoding = () => { decodes++; };
  w.afterSave = next => { if (next.terminalCause) ends++; };
  assert.deepEqual(await w.propose(), w.decodeRefusal);
  const staged = [{ kind: 'propose', label: planId, bytes: 'plan', arrivedAt: w.at, verdict: 'agreement' }];
  assert.deepEqual(w.row.staged, staged);
  assert.deepEqual(w.row.evidence, []);
  w.restart();
  w.at = A + 80_000;
  assert.equal((await w.timer().check()).value.until, w.at);
  assert.deepEqual(await w.propose(), w.decodeRefusal);
  assert.equal(w.row.terminalCause, undefined);
  w.at++;
  assert.equal((await w.propose()).code, 'timeout');
  assert.deepEqual(w.row.staged, staged);
  assert.deepEqual(w.row.evidence, [{ kind: 'propose', packetId: planId, bytes: 'plan', code: 'agreement' }]);
  assert.deepEqual([decodes, ends, w.row.proposalId, w.row.first[planId], w.row.arrivals?.[planId]], [1, 1, undefined, undefined, undefined]);
  assert.deepEqual(w.record, before);
  assert.deepEqual(outcome(w), { ...nothing, cause: 'timeout' });
  assert.deepEqual([w.sent, w.aborts], [[], 0]);
});

test('refused proposal times leave the accept wait and the next proposal free', async () => {
  for (const [generatedAt, code] of [[A + 65_000, 'late'], [null, 'invalid']]) {
    for (const next of ['expire', 'replace']) {
      const w = world({ B: A + 100_000 });
      w.accepted();
      w.record.session.awaitingSince = A + 20_000;
      w.at = A + 65_000;
      w.generatedAt = generatedAt;
      assert.deepEqual(await w.propose(), { ok: false, code });
      assert.deepEqual(w.row.evidence, [{ kind: 'propose', packetId: planId, bytes: 'plan', code }]);
      assert.deepEqual([w.row.proposalId, w.row.arrivals?.[planId], w.row.first[planId]], [undefined, undefined, undefined]);
      w.restart();
      assert.equal((await w.timer().check()).value.until, A + 80_000);
      if (next === 'expire') {
        w.at = A + 80_001;
        assert.equal((await w.propose()).code, 'timeout');
        assert.equal(w.row.terminalCause, 'timeout');
      } else {
        w.generatedAt = A + 10_000;
        const result = await w.worker.ingest(jobId, { kind: 'propose', bytes: 'next', observedAt: w.at });
        assert.equal(result.value.action, 'proposal-received');
        assert.equal(w.row.proposalId, sha256Hex('next'));
      }
    }
  }
  const future = world();
  future.accepted();
  future.generatedAt = A + 10;
  assert.equal((await future.propose()).value.retryAt, A + 10);
  future.restart();
  future.at = A + 10;
  assert.equal((await future.propose()).value.action, 'proposal-received');
  assert.equal(future.row.arrivals[planId], A);
});

test('worker and timer expire open confirmations on the first reading after restart', async () => {
  for (const action of ['receipt', 'reply', 'timer', 'retry']) {
    const w = world();
    const own = w.own(2, 'counter', { sentAt: A });
    w.row.lastClock = A + 50_000;
    w.at = A + 10_000;
    w.restart();
    const result = await ({
      receipt: () => w.receipt(own),
      reply: () => w.turn(packet(3, 'counter', buyer, { refs: { repliesTo: 2 } })),
      timer: () => w.timer().check(), retry: () => w.retry(),
    })[action]();
    assert.equal(result.code, action === 'timer' ? 'negotiation.turn_late' : 'timeout', action);
    assert.deepEqual(w.row.proofs, {});
    assert.equal(w.row.lastClock, A + 50_000);
    uncredited(w, 'timeout');
  }
  const saved = world();
  const prior = saved.own(2, 'accept', { sentAt: A, proofAt: A + 10 });
  saved.row.lastClock = A + 100;
  saved.restart();
  await saved.retry();
  assert.deepEqual(saved.proven, [prior.packetId]);
  assert.equal(saved.row.terminalCause, undefined);
});

test('the first load shares the high time with a timer or worker started later', async () => {
  for (const first of ['timer', 'worker']) {
    const w = world();
    const own = w.own(2, 'counter', { sentAt: A });
    w.at = A + 500;
    if (first === 'timer') await w.timer().check();
    else await w.open();
    w.at = A + 100;
    const result = await w.timer().check();
    assert.equal(result.value.now, A + 500);
    assert.equal((await w.receipt(own)).value.action, 'proof-saved');
    assert.equal(w.row.lastClock, A + 500);
    assert.equal(w.row.terminalCause, undefined);
  }
});

test('the invalid-message stop keeps the wait at the wrong turn across restart', async () => {
  for (const kind of ['answer', 'lower', 'joint']) {
    const w = world();
    if (kind !== 'answer') w.own(kind === 'lower' ? 4 : 2, 'counter', { sentAt: A + 10 });
    w.invalidTurn = true;
    w.at = A + 50;
    const expected = LIMIT + ({ answer: 0, lower: 10, joint: 50 })[kind];
    w.afterSave = row => {
      if (row.processedMessages.length) assert.equal(row.preStopDeadline, expected, kind);
    };
    const wrong = packet(3, 'counter', buyer, { refs: { repliesTo: kind === 'joint' ? 2 : 1 } });
    assert.equal((await w.turn(wrong)).ok, true);
    assert.equal(w.row.preStopDeadline, expected);
    w.own(102, 'abort', { reason: 'invalid-message', sentAt: A + 100 });
    w.restart();
    w.at = expected;
    assert.equal((await w.timer().check()).value.until, expected);
    w.at++;
    await w.timer().check();
    assert.equal(w.row.terminalCause, 'timeout');
    assert.deepEqual(w.sent, []);
  }
});

test('A proposal outside arrival skew stays held even after the generation cutoff', async () => {
  const w = world({ B: A + 100_000 });
  w.accepted();
  w.record.session.awaitingSince = A + 20_000;
  w.at = A + 25_000;
  w.generatedAt = A + 700_000;
  w.refuseProposal = () => ({ status: 'indeterminate', reason: 'clock' });
  assert.deepEqual(await w.propose(), { ok: false, code: 'indeterminate', reason: 'clock' });
  assert.equal((await w.timer().check()).value.until, A + 80_000);
  assert.deepEqual([w.row.preStopDeadline, w.row.terminalCause, w.aborts, w.sent], [undefined, undefined, 0, []]);
  assert.equal(w.proposals, 1);
});

test('A saved reply needs its matching first read to confirm through restart', async () => {
  for (const repliesTo of [undefined, 999]) {
    const w = world();
    const own = w.own(2, 'counter', { sentAt: A });
    const reply = packet(3, 'counter', buyer, { refs: { repliesTo: 2 } });
    w.row.first[hashOf(reply)] = { verdict: 'pass', sequence: 3, repliesTo, verifiedAt: A + 5000 };
    w.row.proofs[own.packetId] = reply;
    w.row.lastClock = A + 50_000;
    w.at = A + 10_000;
    w.restart();
    assert.equal((await w.receipt(own)).code, 'timeout');
    uncredited(w, 'timeout');
  }
});

test('An expired stop wait or unconfirmed turn ends before the seller closes', async () => {
  for (const draft of [true, false]) {
    const w = world();
    w.accepted();
    Object.assign(w.record, { agreement: { finalized: true }, agreementProposal: { arrivedAt: A + 5000, packet: { packetId: planId } } });
    if (draft) {
      w.record.draft = { type: 'abort', body: { reason: 'invalid-message' } };
      w.row.preStopDeadline = A + 30_000;
      w.at = A + 35_000;
    } else {
      w.own(4, 'counter', { sentAt: A });
      w.at = A + T + 1;
    }
    assert.equal((await w.worker.markClosed(jobId)).code, 'timeout');
    assert.deepEqual([w.row.terminalCause, w.row.closedAt], ['timeout', undefined]);
  }
});

test('An undated contradiction or a check after B saves timeout with both proofs', async () => {
  for (const pastB of [true, false]) {
    const w = await contradicted(pastB ? LIMIT : undefined, pastB ? LIMIT : A + 10, 'number_conflict');
    if (pastB) w.row.B = LIMIT - 1;
    assert.equal((await w.send()).code, 'timeout');
    assert.deepEqual([w.row.terminalCause, w.row.evidence[0].proofs.length, w.aborts], ['timeout', 2, 0]);
  }
});

test('a late proposal cannot clear an undecided one or override work still owed', () => {
  const { row, record } = world();
  record.session.status = 'aborted';
  const late = { kind: 'propose', label: planId, bytes: 'plan', arrivedAt: A, verdict: 'late' };
  const next = { kind: 'propose', label: sha256Hex('next'), bytes: 'next', arrivedAt: A + 1 };
  row.staged = [late];
  assert.equal(provenEnd(row, record, A), 'aborted');
  assert.equal(provenEnd({ ...row, purchase: {} }, record, A), undefined);
  assert.equal(provenEnd({ ...row, heldAbort: peerAbort(3) }, record, A), undefined);
  assert.equal(provenEnd(row, { ...record, draft: {} }, A), undefined);
  assert.equal(provenEnd(row, { ...record, outbox: [{ state: 'indeterminate', packet: peerAbort(3) }] }, A), undefined);
  for (const staged of [[late, next], [next, late], [late, { ...next, verdict: 'late', bytes: '' }]]) {
    assert.equal(provenEnd({ ...row, staged }, record, A), undefined);
  }
});

test('recovery and release agree on refusals and unknown entries', () => {
  const { row, record } = world();
  record.session.status = 'aborted';
  const proposal = { kind: 'propose', label: planId, bytes: 'plan', arrivedAt: A };
  const idle = classifyDurablePoint(row, record);
  const both = item => [provenEnd({ ...row, staged: [item] }, record, A),
    classifyDurablePoint({ ...row, staged: [item] }, record)];
  for (const verdict of ['late', 'invalid']) assert.deepEqual(both({ ...proposal, verdict }), ['aborted', idle]);
  const unknown = [{ ...proposal, kind: 'other', verdict: 'late' }, { ...proposal, verdict: 'indeterminate' },
    { ...proposal, verdict: 'invalid', arrivedAt: -1 }, null];
  assert.deepEqual(unknown.map(both), unknown.map(() => [undefined, 'staged-input']));
});

test('only an ended lifecycle with no remaining work can give back a place with retained refusal bytes', () => {
  const { row, record } = world();
  const refused = { kind: 'propose', label: planId, bytes: 'plan', arrivedAt: A, verdict: 'agreement' };
  const proposal = { ...refused };
  delete proposal.verdict;
  const turn = peerAbort(3);
  row.staged = [refused];
  const saved = structuredClone(row);
  const reader = createAgreementReader({});
  assert.equal(provenEnd(row, record, A), undefined);
  assert.deepEqual(reader.waiting(row), []);
  assert.equal(classifyDurablePoint(row, record), classifyDurablePoint({ ...row, staged: [] }, record));
  assert.notEqual(classifyDurablePoint(row, record), 'staged-input');
  record.session.status = 'aborted';
  assert.equal(provenEnd(row, record, A), 'aborted');
  assert.equal(provenEnd(row, null, A), undefined);
  assert.equal(provenEnd({ ...row, heldAbort: turn }, record, A), undefined);
  assert.equal(provenEnd(row, { ...record, draft: { type: 'abort' } }, A), undefined);
  assert.equal(provenEnd(row, { ...record, outbox: [{ state: 'pending', packet: turn }] }, A), undefined);
  for (const item of [turn, proposal]) {
    const waiting = { ...row, staged: [refused, item] };
    assert.equal(provenEnd(waiting, record, A), undefined);
    assert.equal(classifyDurablePoint(waiting, record), 'staged-input');
    assert.equal(reader.waiting(waiting).length, item === turn ? 0 : 1);
  }
  assert.deepEqual(row, saved);
});

test('timeout during proposal receipt is saved and answered before the next step', async () => {
  for (const result of [{ code: 'negotiation.turn_late' }, {}]) {
    const w = world();
    w.accepted();
    w.refuseProposal = () => {
      w.at += T + 1;
      w.record.session.status = 'timed-out';
      return { status: 'rejected', reason: 'time ran out', record: w.record, ...result };
    };
    assert.deepEqual(await w.propose(), { ok: false, code: 'timeout' });
    assert.equal(w.row.terminalCause, 'timeout');
    w.restart();
    assert.equal(provenEnd(w.row, w.record, w.at), 'timeout');
    const { createTalkPlacePorts } = await import('../src/dacs/negotiation/place-ports.mjs');
    const ports = createTalkPlacePorts({ seller, now: () => w.at, lifecycle: { load: () => ({ status: 'ok', record: w.record }) },
      records: { retainsCommitmentWork: () => false, retainsPaymentWork: () => false,
        holdsRecordedPayment: () => false, inspectWireOperation: () => ({ state: 'none' }) } });
    assert.equal((await ports.inspect(w.row)).value.noIssue, true);
    for (const agreement of [{}, { signature: 'saved' }]) {
      w.row.signatureSlots.agreement = agreement;
      assert.equal((await ports.inspect(w.row)).value.noIssue, false);
      w.at = w.row.B + 22 * 60_000;
      assert.equal((await ports.inspect(w.row)).value.noIssue, false);
    }
  }
});

test('a decoder refusal without a code leaves no lasting verdict', async () => {
  for (const code of [undefined, '', 1]) {
    const w = world();
    w.accepted();
    w.decodeRefusal = { ok: false, code };
    assert.deepEqual(await w.propose(), { ok: false, code: 'indeterminate' });
    assert.equal(w.row.staged[0].verdict, undefined);
  }
});

test('a damaged staged collection keeps the place without throwing', () => {
  const { row, record } = world();
  record.session.status = 'aborted';
  for (const staged of [{}, 'damaged', null]) {
    const damaged = { ...row, staged };
    assert.equal(provenEnd(damaged, record, A), undefined);
    assert.equal(classifyDurablePoint(damaged, record), 'staged-input');
    assert.equal(provenEnd({ ...damaged, terminalCause: 'timeout' }, record, row.B + 1), undefined);
  }
});

test('an unreadable deadline can be checked again after restart', async () => {
  const w = world();
  w.accepted();
  w.deadline = NaN;
  const result = await w.propose();
  assert.equal(w.row.staged[0].verdict, undefined);
  assert.equal(result.code, 'indeterminate');
  assert.equal(w.proposals, 0);
  w.restart();
  w.deadline = A + T;
  assert.equal((await w.propose()).ok, true);
  assert.equal(w.proposals, 1);
});
