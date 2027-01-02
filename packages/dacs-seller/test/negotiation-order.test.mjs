import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import {
  buildFourHooks, checkClosureEligibility, classifyInput, evaluateProposalSkew,
  highestProcessedOf, numberFloorOf, openChannelSeed, parseTurnPacket,
  recordContradiction, recordProcessed, turnMessageHash,
} from '../src/dacs/negotiation/order.mjs';
import { initial, jobId } from './helpers/negotiation-store.mjs';

const hash = value => sha256Hex(canonicalize(value));
const { buyer, seller } = initial().binding;
const channelId = hash('channel');
const now = initial().lastClock;

function makeTurn(sequence, type = 'offer', extra = {}) {
  const unsigned = { canonicalChannelMessageVersion: '1', channelId, sequence, sender: buyer, sentAt: now,
    type, body: { rfqBodyVersion: '1', ...extra.body } };
  const message = { ...unsigned, signature: { algorithm: 'ed25519', signer: buyer, value: 'sig' } };
  return { packet: { kind: 'turn', packetId: 'p' + sequence, message: Buffer.from(JSON.stringify(message)).toString('base64url') },
    unsigned, messageHash: hash(unsigned) };
}

test('number floor separates allocation from processed marks and preserves ignored turns', () => {
  let row = { ...initial(), highestAuthentic: 5, highestReserved: 6, reservedNumbers: [8], signatureSlots: { 'turn:9': {} } };
  const record = { numberGiven: 7 };
  assert.equal(highestProcessedOf(row), 0);
  assert.equal(numberFloorOf(row, record), 9);
  row = recordProcessed(row, 4, hash('ignored'), 'ignored');
  assert.equal(highestProcessedOf(row), 4);
  assert.equal(recordProcessed(row, 4, hash('ignored'), 'ignored'), row);
  assert.throws(() => recordProcessed(row, 4, hash('other')), /number_conflict/);
  assert.equal(numberFloorOf({ ...initial(), processedMessages: [{ sequence: 3, messageHash: hash('m3') }] }, { numberGiven: 5 }), 5);
});

test('parseTurnPacket and turnMessageHash compute CH-8 over the unsigned envelope', () => {
  const { packet, unsigned, messageHash } = makeTurn(3);
  const parsed = parseTurnPacket(packet);
  assert.equal(parsed.messageHash, messageHash);
  assert.deepEqual(parsed.unsigned, unsigned);
  assert.equal(turnMessageHash({ ...unsigned, signature: { value: 's' } }), messageHash);
  assert.equal(parseTurnPacket({ ...packet, message: 'bad' }), null);
  assert.equal(parseTurnPacket({ kind: 'receipt', message: packet.message }), null);
  const dupKey = Buffer.from(JSON.stringify(unsigned).replace('"sequence":', '"sequence":1,"sequence":')).toString('base64url');
  assert.equal(parseTurnPacket({ kind: 'turn', packetId: 'dup', message: dupKey }), null);
});

test('classifyInput applies closure, end, abort, duplicate, collision, order and expiry in order', () => {
  const h1 = hash('m1');
  const h2 = hash('m2');
  const base = { ...initial(), processedMessages: [{ sequence: 5, messageHash: h1, eligibleReceipt: true }], highestProcessed: 5 };
  const opts = { verifiedAt: now, until: now + 1000, authenticated: true, reflected: false, peerAbort: false, receiptConflict: false, exactRepeatProposal: false };
  assert.equal(classifyInput(base, null, { sequence: 6, messageHash: h2 }, { ...opts, authenticated: false }).action, 'drop');
  assert.equal(classifyInput(base, null, { sequence: 6, messageHash: h2 }, { ...opts, reflected: true }).action, 'drop');
  assert.equal(classifyInput({ ...base, closedAt: now }, null, { sequence: 6, messageHash: h2 }, opts).action, 'evidence-only');
  assert.equal(classifyInput({ ...base, closedAt: now }, null, { sequence: 6, messageHash: h2 }, { ...opts, exactRepeatProposal: true }).action, 'repeat-proposal');
  assert.equal(classifyInput({ ...base, terminalCause: 'aborted' }, null, { sequence: 6, messageHash: h2 }, { ...opts, exactRepeatProposal: true }).action, 'evidence-only');
  assert.equal(classifyInput(base, { agreement: { finalized: true } }, { sequence: 6, messageHash: h2 }, { ...opts, peerAbort: true }).action, 'abort-before-closure');
  assert.equal(classifyInput(base, null, { sequence: 6, messageHash: h2 }, { ...opts, peerAbort: true }).action, 'peer-abort');
  assert.deepEqual(classifyInput(base, null, { sequence: 5, messageHash: h1 }, { ...opts, peerAbort: true }), { action: 'duplicate', eligibleReceipt: true, peerAbort: true });
  assert.equal(classifyInput(base, null, { sequence: 5, messageHash: h2 }, { ...opts, peerAbort: true }).code, 'number_conflict');
  assert.equal(classifyInput(base, null, { sequence: 3, messageHash: h2 }, { ...opts, peerAbort: true }).code, 'order_conflict');
  assert.deepEqual(classifyInput(base, null, { sequence: 6, messageHash: h2 }, { ...opts, peerAbort: true, verifiedAt: now + 1001 }), { action: 'timeout', peerAbort: true });
  assert.equal(classifyInput(base, null, { sequence: 6, messageHash: h2 }, { ...opts, receiptConflict: true }).code, 'number_conflict');
  assert.deepEqual(classifyInput(base, null, { sequence: 5, messageHash: h1 }, opts), { action: 'duplicate', eligibleReceipt: true });
  assert.equal(classifyInput(base, null, { sequence: 5, messageHash: h2 }, opts).code, 'number_conflict');
  assert.equal(classifyInput(base, null, { sequence: 3, messageHash: h2 }, opts).code, 'order_conflict');
  for (const verifiedAt of [now + 1001, null, undefined, NaN]) {
    assert.equal(classifyInput(base, null, { sequence: 6, messageHash: h2 }, { ...opts, verifiedAt }).action, 'timeout');
  }
  assert.equal(classifyInput(base, null, { sequence: 6, messageHash: h2 }, { ...opts, verifiedAt: now + 1000 }).action, 'live');
  assert.equal(classifyInput(base, null, { sequence: 6, messageHash: h2 }, opts).action, 'live');
});

test('recordContradiction keeps both proofs and never reopens an ended or closed talk', () => {
  const live = recordContradiction(initial(), 'order_conflict', 'p3', 'p5');
  assert.equal(live.stopped, true);
  assert.equal(live.terminalCause, 'channel-failure');
  assert.deepEqual(live.contradictions, [{ code: 'order_conflict', proofs: ['p3', 'p5'] }]);
  const closed = recordContradiction({ ...initial(), closedAt: now }, 'number_conflict', 'a', 'b');
  assert.equal(closed.terminalCause, undefined);
  assert.equal(closed.stopped, false);
  assert.equal(closed.contradictions.length, 1);
  const ended = recordContradiction({ ...initial(), terminalCause: 'aborted' }, 'number_conflict', 'a', 'b');
  assert.equal(ended.terminalCause, 'aborted');
});

test('evaluateProposalSkew enforces first arrival, future wait and 600s bounds', () => {
  const until = now + 300_000;
  assert.deepEqual(evaluateProposalSkew(now, null, now, until), { status: 'hold', code: 'indeterminate' });
  assert.equal(evaluateProposalSkew(now, now, until + 1, until).status, 'late');
  assert.equal(evaluateProposalSkew(now - 600_000, now, now, until).status, 'ready');
  assert.equal(evaluateProposalSkew(now - 600_001, now, now, until).status, 'stale');
  assert.deepEqual(evaluateProposalSkew(now + 600_000, now, now, until), { status: 'future', retryAt: now + 600_000 });
  assert.equal(evaluateProposalSkew(now + 600_001, now, now, until).status, 'stale');
  assert.equal(evaluateProposalSkew(now + 100, now, now, until, now + 99).status, 'late');
  assert.equal(evaluateProposalSkew(now + 100, now, now, until, now + 100).status, 'future');
  assert.equal(evaluateProposalSkew(now + 100, now, now + 101, until, now + 100).status, 'ready');
});

test('checkClosureEligibility refuses stops, contradictions, unmarked late writes and accepts fresh in-time reading', () => {
  const B = now + 90 * 60_000;
  const T = 300_000;
  const record = { agreement: { finalized: true }, agreementProposal: { arrivedAt: now, packet: { packetId: 'prop' } } };
  assert.deepEqual(checkClosureEligibility(initial(), record, now + T, B, T), { ok: true, closedAt: now + T });
  assert.equal(checkClosureEligibility(initial(), record, now + T + 1, B, T).code, 'timeout');
  assert.equal(checkClosureEligibility(initial(), { agreement: { finalized: true }, agreementProposal: { arrivedAt: B - T + 100, packet: { packetId: 'prop' } } }, B + 1, B, T).code, 'late');
  assert.equal(checkClosureEligibility({ ...initial(), stopped: true }, record, now, B, T).code, 'stopped');
  assert.equal(checkClosureEligibility({ ...initial(), heldAbort: { id: 'a' } }, record, now, B, T).code, 'aborted');
  assert.equal(checkClosureEligibility({ ...initial(), contradictions: [{ code: 'order_conflict' }] }, record, now, B, T).code, 'channel-failure');
  assert.equal(checkClosureEligibility({ ...initial(), closedAt: now }, record, now, B, T).code, 'already_closed');
});

test('buildFourHooks and openChannelSeed bind synchronous hooks and deterministic channelId', () => {
  assert.equal(buildFourHooks({ jobId, getRow: () => null }), null);
  assert.equal(buildFourHooks({ getRow: () => null, getRecord: () => null, verifyFirstRead: () => null }), null);
  const row = { ...initial(), highestReserved: 5, arrivals: { prop: now + 10, propRec: now + 99 }, submissions: { p2: now + 20 } };
  const hooks = buildFourHooks({
    jobId,
    getRow: () => row,
    getRecord: () => ({ numberGiven: 4, agreementProposal: { packet: { packetId: 'propRec' }, arrivedAt: now + 15 } }),
    verifyFirstRead: h => ({ verdict: h === hash('ok') ? 'pass' : 'fail', inTime: h === hash('ok') }),
  });
  assert.equal(hooks.numberFloor(jobId), 5);
  assert.equal(hooks.numberFloor('other'), 0);
  assert.equal(hooks.mayConfirmReply(hash('ok')), true);
  assert.equal(hooks.mayConfirmReply(hash('bad')), false);
  assert.equal(hooks.firstArrival('prop'), now + 10);
  assert.equal(hooks.firstArrival('propRec'), now + 15);
  assert.equal(hooks.firstArrival('missing'), null);
  assert.equal(hooks.firstSubmitted('p2'), now + 20);
  assert.equal(hooks.firstSubmitted('missing'), null);
  const bound = { ...initial(), binding: { jobId, buyer, seller, listingPin: { listingId: 'l', version: 1, contentHash: hash('list') } } };
  const opened = openChannelSeed(bound, { role: 'buyer', sig: '1' }, { role: 'seller', sig: '2' });
  assert.match(opened.channelId, /^[a-f0-9]{64}$/);
  assert.equal(opened.buyerNonce, hash({ role: 'buyer', sig: '1' }));
  assert.equal(opened.sellerNonce, hash({ role: 'seller', sig: '2' }));
  assert.deepEqual(openChannelSeed(bound, { role: 'buyer', sig: '1' }, { role: 'seller', sig: '2' }), opened);
});
