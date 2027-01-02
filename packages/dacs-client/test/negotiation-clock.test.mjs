import assert from 'node:assert/strict';
import test from 'node:test';
import {
  confirmationState, createTalkClock, firstSubmitted, firstTurnDeadline,
  packetDeadline, purchaseCap, talkWindow,
} from '../src/dacs/negotiation-clock.mjs';

const terms = { preparedAt: 1000, timeoutSec: 300, deadlineSecAfterCommit: 21600 };
const window = talkWindow(terms, 8_000_000);

test('Clock takes the largest saved, wall and elapsed reading across sleep and rollback', () => {
  let wall = 1000, tick = 700;
  const { start, read } = createTalkClock({ wallMs: () => wall, monotonicMs: () => tick });
  assert.equal(start, 1000);
  assert.equal(read(1002), 1002);
  wall += 301_000;
  assert.equal(read(1002), 302_000);
  wall = 900;
  assert.equal(read(302_000), 302_000);
  tick += 301_001;
  assert.equal(read(302_000), 302_001);
  tick--;
  assert.throws(() => read(0), RangeError);
  const restart = createTalkClock({ wallMs: () => 1001, monotonicMs: () => 0 });
  assert.equal(restart.read(1000), 1001);
});

test('Clock refuses unsafe timestamps, invalid intervals and overflowing sums', () => {
  const max = Number.MAX_SAFE_INTEGER;
  let tick = 0;
  const clock = createTalkClock({ wallMs: () => max, monotonicMs: () => tick });
  assert.equal(clock.read(0), max);
  tick++;
  assert.throws(() => clock.read(0), RangeError);
  for (const bad of [NaN, Infinity, -1, 0.1, '1', null, max + 1]) {
    assert.throws(() => createTalkClock({ wallMs: () => bad, monotonicMs: () => 0 }), RangeError);
    assert.throws(() => talkWindow(terms, bad), RangeError);
  }
  for (const timeoutSec of [59, 14_401, 60.5]) {
    assert.throws(() => talkWindow({ ...terms, timeoutSec }, 8_000_000), RangeError);
  }
  assert.throws(() => purchaseCap({ ...terms, deadlineSecAfterCommit: max }), RangeError);
  assert.throws(() => purchaseCap({ ...terms, preparedAt: max - 7_200_000 }), RangeError);
});

test('Silence bounds the first wait, signing and session by the saved purchase and listing', () => {
  assert.equal(purchaseCap(terms), 7_201_000);
  assert.deepEqual(window, { end: 5_401_000, signBy: 5_071_000, timeoutMs: 300_000, sessionEnd: 7_201_000 });
  assert.equal(talkWindow(terms, 4_000_000).sessionEnd, 5_800_000);
  assert.equal(talkWindow({ ...terms, listingEnd: 4_000_000 }, 8_000_000).end, 2_200_000);
  assert.equal(talkWindow({ ...terms, deadlineSecAfterCommit: 3600 }, 8_000_000).end, 1_801_000);
  assert.equal(talkWindow({ ...terms, timeoutSec: 1200 }, 8_000_000).signBy, 4_171_000);
  assert.throws(() => talkWindow(terms, 330_999), RangeError);
  const saved = { ...window, openedAt: 5000 };
  assert.equal(firstTurnDeadline(saved, 8000), 305_000);
  assert.equal(firstTurnDeadline(saved, 4000), 304_000);
  assert.equal(firstTurnDeadline({ ...saved, openedAt: 5_000_000 }), window.signBy);
});

test('First send uses the queue wait until submission and independent waits afterwards', () => {
  const talk = { ...window, submissions: [] };
  const entry = { packet: { packetId: 'offer' }, queuedAt: 4000 };
  assert.equal(firstSubmitted(talk, 'offer'), null);
  assert.equal(packetDeadline(talk, entry, 1000), 304_000);
  assert.equal(packetDeadline(talk, entry, 6000), 306_000);
  talk.submissions.push({ packetId: 'offer', firstSubmitted: 7000 });
  talk.submissions.push({ packetId: 'stop', firstSubmitted: 250_000 });
  assert.equal(packetDeadline(talk, entry, 260_000), 307_000);
  assert.equal(packetDeadline(talk, { packet: { packetId: 'stop' } }, 260_000), 550_000);
  assert.equal(packetDeadline({ ...talk, end: 306_999 }, entry, 0), 306_999);
});

test('Clock keeps only timely verified proof across expiry and delayed recovery', () => {
  for (const kind of ['receipt', 'reply']) {
    for (const delta of [-1, 0, 1]) {
      const proof = { kind, observedAt: 2000, verifiedAt: 301_000 + delta };
      const saved = { firstSubmitted: 1000, proof };
      assert.equal(confirmationState(window, saved, 330_000, false), delta > 0 ? 'expired' : 'proven');
      assert.equal(confirmationState(window, { ...saved, expired: true }, 330_000, false), 'expired');
      assert.equal(confirmationState(window, { firstSubmitted: 1000 }, proof.verifiedAt, false),
        delta > 0 ? 'expired' : 'open');
    }
  }
});

test('Clock requires a positive delivery interval for the purchase cap', () => {
  assert.throws(() => purchaseCap({ ...terms, deadlineSecAfterCommit: 0 }), RangeError);
});

test('Rollback retains proof verified between first submission and the inclusive deadline', () => {
  assert.equal(confirmationState(window, { firstSubmitted: 1000 }, 1000, true), 'expired');
  for (const [verifiedAt, expected] of [[999, 'expired'], [1000, 'proven'], [301_000, 'proven'], [301_001, 'expired']]) {
    const submission = { firstSubmitted: 1000, proof: { verifiedAt } };
    assert.equal(confirmationState(window, submission, 301_001, true), expected);
  }
});
