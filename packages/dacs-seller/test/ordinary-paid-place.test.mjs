import test from 'node:test';
import assert from 'node:assert/strict';
import { paidPlace } from './helpers/paid-place.mjs';

test('a completed ordinary wire payment returns units and both places without a delivery annotation', async t => {
  const w = await paidPlace(t);
  assert.ok(w.capacity().capacityReport().allotted > 0);
  w.end('finalised');
  for (let pass = 0; pass < 2; ++pass) {
    assert.deepEqual([w.capacity().capacityReport().allotted, ...w.places()], [0, true, 0]);
    w.restart();
    w.cleanup();
  }
  await w.next();
});
