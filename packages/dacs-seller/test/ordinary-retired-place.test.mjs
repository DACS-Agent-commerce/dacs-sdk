import test from 'node:test';
import assert from 'node:assert/strict';
import { JOB } from './helpers/reservation-accounting-fixture.mjs';
import { paidPlace } from './helpers/paid-place.mjs';

test('a retired paid order stays retired when the operator forgets its non-finalised session', async t => {
  const w = await paidPlace(t, { annotate: true });
  w.end('settle-failed');
  assert.deepEqual(w.places(), [true, 0]);
  for (let pass = 0; pass < 2; ++pass) {
    w.restart();
    assert.equal(w.f.db.prepare('SELECT state FROM kit_terminal_closures WHERE jobId = ?').get(JOB).state, 'settle-failed');
    const before = w.observations();
    assert.deepEqual(w.places(), [true, 0]);
    assert.equal(w.observations(), before, 'a retired ordinary place needs no journal reread');
    w.cleanup();
  }
  await w.next();
});
