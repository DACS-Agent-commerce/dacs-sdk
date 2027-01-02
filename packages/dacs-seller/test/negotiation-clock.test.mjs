import test from 'node:test';
import assert from 'node:assert/strict';
import { clockTime, entryEnd, schedule, sellerWindow, withinWindow } from '../src/dacs/negotiation/clock.mjs';

const minute = 60_000, T = 300_000, A = 10_000_000;
const B = A + 90 * minute;
const F = B - T - 30_000;
const limits = { now: A, sessionEnd: B + 30 * minute, timeoutSec: 300, maxTurns: 4 };
const deadlineOf = ({ session, agreementProposal }) =>
  (agreementProposal?.arrivedAt ?? session.awaitingSince) + session.timeoutMs;

test('range admission checks the authenticated end, Listing and available signing time before reservation', () => {
  const end = limits.sessionEnd + 30_000;
  for (const delta of [-1, 0, 1]) {
    const sessionEnd = end + delta;
    const window = sellerWindow({ ...limits, sessionEnd });
    if (delta <= 0) assert.deepEqual(window, { B: B + 30_000 + delta, F: F + 30_000 + delta, T });
    else assert.equal(window, null);
  }
  const listingEnd = A + 60 * minute;
  assert.equal(sellerWindow({ ...limits, listingEnd, sessionEnd: listingEnd }).B, A + 30 * minute);
  assert.equal(sellerWindow({ ...limits, listingEnd, sessionEnd: listingEnd + 1 }), null);
  assert.equal(sellerWindow({ ...limits, now: F + 1 }), null);
  for (const maxTurns of [1, 5]) assert.equal(sellerWindow({ ...limits, maxTurns }), null);
  for (const timeoutSec of [59, 14_401, 60.5]) assert.throws(() => sellerWindow({ ...limits, timeoutSec }), RangeError);
  assert.throws(() => sellerWindow({ ...limits, sessionEnd: Number.MAX_SAFE_INTEGER + 1 }), RangeError);
});

test('the seller can receive a timely accept or proposal after the last signing instant', () => {
  const open = { now: F + 1, F, until: B };
  for (const type of ['offer', 'counter', 'accept', 'propose']) {
    for (const delta of [-1, 0, 1]) {
      assert.equal(withinWindow({ ...open, now: F + delta }, type), delta <= 0);
      assert.equal(withinWindow(open, type, F + delta), delta <= 0);
    }
  }
  assert.ok(withinWindow({ ...open, now: F + 10_000 }, 'propose', F - 10_000));
  for (const type of ['reject', 'abort', 'receipt']) {
    assert.ok(withinWindow({ ...open, now: B }, type));
    assert.equal(withinWindow({ ...open, now: B + 1 }, type), false);
  }
  assert.equal(withinWindow({ ...open, now: B }, 'complete'), false);
  assert.equal(withinWindow({ ...open, now: B + 1 }, 'complete'), false);
  assert.equal(withinWindow(open, 'unknown'), false);
});

test('entry requires both openings by the earlier of the issue limit and the talk end', () => {
  for (const delta of [-1, 0, 1]) {
    const issuedAt = B - T + delta;
    const expiresAt = entryEnd({ B, T }, issuedAt);
    const plan = schedule({ B, entry: { expiresAt } }, { record: null, timeoutMs: T, issuedAt }, deadlineOf);
    assert.equal(plan.until, B + Math.min(delta, 0));
    assert.equal(plan.cause, delta > 0 ? 'late' : 'timeout');
    for (const offset of [-1, 0, 1]) {
      assert.equal(withinWindow({ ...plan, now: plan.until + offset }, 'receipt'), offset <= 0);
    }
  }
  assert.throws(() => entryEnd({ B, T }, Number.MAX_SAFE_INTEGER), RangeError);
});

test('seller waits use local save and first arrival with a separate request cutoff after closure', () => {
  const session = { startedAt: A, awaitingSince: A, timeoutMs: T, status: 'open' };
  const record = { session, outbox: [] };
  const view = { record, timeoutMs: T, proposalId: null };
  assert.equal(schedule({ B }, view, deadlineOf).until, A + T);
  session.status = 'accepted';
  session.awaitingSince = A + 1_000;
  assert.equal(schedule({ B }, view, deadlineOf).until, A + T + 1_000);
  record.agreementProposal = { arrivedAt: A + 280_000 };
  const review = schedule({ B }, view, deadlineOf);
  assert.equal(review.until, A + 580_000);
  const request = schedule({ B, closedAt: review.until }, view, deadlineOf);
  for (const delta of [-1, 0, 1]) {
    assert.equal(withinWindow({ ...review, now: review.until + delta }, 'complete'), false);
    assert.equal(withinWindow({ ...request, now: B + delta }, 'complete'), delta <= 0);
    assert.equal(withinWindow({ ...request, now: B + delta }, 'receipt'), false);
  }
  assert.equal(request.until, B + 21 * minute);
  assert.equal(request.cause, 'late');
  assert.throws(() => schedule({ B }, view, () => Number.MAX_SAFE_INTEGER + 1), RangeError);
});

test('only a valid closure time starts the request wait and an absent proposal needs no arrival', () => {
  const record = { session: { timeoutMs: T, awaitingSince: A }, outbox: [] };
  const view = { record, timeoutMs: T };
  for (const closedAt of [NaN, -1, B + 1]) {
    assert.throws(() => schedule({ B, closedAt }, view, deadlineOf), RangeError);
  }
  assert.equal(schedule({ B }, view, deadlineOf).until, A + T);
});

test('clock uses saved, wall and monotonic time and rejects arithmetic overflow', () => {
  assert.equal(clockTime(1000, 999, 300, 600), 1000);
  assert.equal(clockTime(1000, 301_000, 900, 50), 301_000);
  assert.equal(clockTime(1000, 999, 1000, 301_000), 302_000);
  assert.throws(() => clockTime(0, 0, Number.MAX_SAFE_INTEGER, 1), RangeError);
  for (const invalid of [-1, 0.1, NaN, '0', null]) assert.throws(() => clockTime(0, invalid, 0, 0), RangeError);
});
