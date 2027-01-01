import test from 'node:test';
import assert from 'node:assert/strict';
import { createReservationCoordinator } from '../src/dacs/seller-reservation-accounting.mjs';
import { paidPlace } from './helpers/paid-place.mjs';

test('the direct ordinary report at zero free units returns its paid answer with either nonce', async t => {
  const w = await paidPlace(t), { used, allotted } = w.capacity().capacityReport();
  for (let pass = 0; pass < 2; ++pass) {
    w.restart(used + allotted);
    assert.equal(w.capacity().capacityReport().free, 0);
    const coordinator = createReservationCoordinator({ accounting: w.f.store().reservationAccounting,
      capacity: w.capacity(), inspectOperation: w.view });
    const before = [w.f.rows(), w.f.nonces()];
    for (const input of [w.first, await w.report()]) {
      const effect = await coordinator.reserveCoordinated({ ...input, retainedWork: false, answersCompletedAtCapacity: true });
      assert.deepEqual(effect, { state: 'completed', outcome: w.answer });
      assert.deepEqual([w.f.rows(), w.f.nonces()], before);
      w.stillPaid();
    }
  }
  w.restart();
  w.end('finalised');
  await w.next();
});
