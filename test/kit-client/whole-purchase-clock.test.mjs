import assert from 'node:assert/strict';
import test from 'node:test';
import { scriptedClock } from './paid-world.mjs';
import { paymentClock } from '../../packages/dacs-client/src/host/purchase-ops.mjs';
import { sharePurchaseClock } from './whole-purchase-clock.mjs';

test('seller, buyer elapsed time and block timestamps agree across a reopen and a new order', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const clock = scriptedClock({ prepared: [] });
  const start = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => start);
  const wall = { offsetMs: 0 };
  const now = () => start + wall.offsetMs;
  sharePurchaseClock(t, { wall, clock, options: { now } });

  t.mock.timers.tick(100);
  assert.equal(now(), start + 100);
  for (const db of [{}, {}]) {
    const before = paymentClock(db, now);
    clock.advance(1234);
    const generatedAt = paymentClock(db, now);
    assert.equal(generatedAt, before + 1234);
    assert.equal(now(), generatedAt);
    assert.equal(Date.now(), generatedAt);
    assert.equal(Math.floor(Date.now() / 1000), Math.floor(generatedAt / 1000));
    assert.equal(paymentClock({}, now), generatedAt);
  }
});
