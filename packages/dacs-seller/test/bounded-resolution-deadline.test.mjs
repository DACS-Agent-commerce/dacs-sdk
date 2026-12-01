import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveWithDeadline } from '../src/util/bounded-resolution.mjs';

const MAX_TIMER_MS = 2_147_483_647;

test('resolveWithDeadline refuses timeouts outside 1..2147483647 before a timer or provider call', async () => {
  const delays = [];
  const original = globalThis.setTimeout;
  globalThis.setTimeout = (fn, delay, ...args) => {
    delays.push(delay);
    return original(fn, delay, ...args);
  };
  try {
    for (const timeoutMs of [0, -1, 1.5, 2_147_483_648, Number.NaN]) {
      let called = false;
      await assert.rejects(
        () => resolveWithDeadline(() => { called = true; return 'late'; }, { timeoutMs }),
        (error) => error instanceof TypeError && error.message === `timeoutMs must be an integer from 1 to ${MAX_TIMER_MS}`,
      );
      assert.equal(called, false, `provider ran for ${timeoutMs}`);
    }
    assert.deepEqual(delays, []);
  } finally {
    globalThis.setTimeout = original;
  }
});

test('resolveWithDeadline arms the 32-bit ceiling and still times out a valid short deadline', async () => {
  const delays = [];
  const original = globalThis.setTimeout;
  globalThis.setTimeout = (fn, delay, ...args) => {
    delays.push(delay);
    return original(fn, delay, ...args);
  };
  try {
    assert.equal(await resolveWithDeadline(() => 'ok', { timeoutMs: MAX_TIMER_MS }), 'ok');
    await assert.rejects(
      resolveWithDeadline(() => new Promise(() => {}), { timeoutMs: 20 }),
      (error) => error instanceof Error && error.message === 'resolver-timeout',
    );
  } finally {
    globalThis.setTimeout = original;
  }
  assert.ok(delays.includes(MAX_TIMER_MS));
  assert.ok(delays.includes(20));
  assert.equal(delays.every((delay) => Number.isSafeInteger(delay) && delay >= 1 && delay <= MAX_TIMER_MS), true);
});
