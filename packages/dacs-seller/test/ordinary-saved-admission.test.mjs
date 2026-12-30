import test from 'node:test';
import assert from 'node:assert/strict';
import { paidPlace } from './helpers/paid-place.mjs';
import { canonicalize, DACS_STANDARD_PIN, sha256Hex } from '@kynesyslabs/dacs';
import { createReservationCoordinator } from '../src/dacs/seller-reservation-accounting.mjs';
import { BUYER, JOB, JOB2 } from './helpers/reservation-accounting-fixture.mjs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';

function saveAdmission(w, job) {
  const bytes = Buffer.from(canonicalize({ ...w.first.payload, jobId: job })), hash = sha256Hex(bytes);
  const admission = canonicalize({ jobId: job, party: BUYER.claim, role: 'buyer', admittedAt: w.f.now(),
    pin: { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS } });
  w.f.db.prepare('INSERT INTO kit_saved_requests VALUES (?, ?, ?, ?, ?, ?)').run(
    job, bytes, hash, sha256Hex('policy'), admission, w.f.now());
  return { hash, admission };
}

test('a saved buyer admission still needs delivery, and a damaged copy needs repair even after delivery', async t => {
  const w = await paidPlace(t);
  const { hash, admission } = saveAdmission(w, JOB);
  w.end('finalised');
  assert.deepEqual(w.places(), [false, 1]);
  assert.ok(w.capacity().capacityReport().allotted > 0);
  w.verifyDelivery();
  const update = w.f.db.prepare('UPDATE kit_saved_requests SET hash = ?, admission = ? WHERE job = ?');
  for (const [digest, record] of [[hash, '{'], [sha256Hex('damage'), admission]]) {
    update.run(digest, record, JOB);
    w.restart();
    w.cleanup();
    assert.deepEqual(w.places(), [false, 1]);
    assert.ok(w.capacity().capacityReport().allotted > 0);
    w.stillPaid();
  }
  update.run(hash, admission, JOB);
  w.restart();
  w.cleanup();
  assert.deepEqual([w.capacity().capacityReport().allotted, ...w.places()], [0, true, 0]);
  await w.next();
});

test('only the direct payment’s own saved buyer admission changes the decision at capacity', async t => {
  const w = await paidPlace(t);
  const { used, allotted } = w.capacity().capacityReport();
  saveAdmission(w, JOB2);
  w.restart(used + allotted);
  const retry = input => createReservationCoordinator({ accounting: w.f.store().reservationAccounting,
    capacity: w.capacity(), inspectOperation: w.view }).reserveCoordinated({ ...input, retainedWork: false, answersCompletedAtCapacity: true });
  assert.deepEqual(await retry(w.first), { state: 'completed', outcome: w.answer });
  const { admission } = saveAdmission(w, JOB);
  w.restart(used + allotted);
  await assert.rejects(retry(w.first), { code: 'peer_request_replayed', status: 409 });
  await assert.rejects(retry(await w.report()), { code: 'peer_store_capacity', status: 503 });
  const update = w.f.db.prepare('UPDATE kit_saved_requests SET admission = ? WHERE job = ?');
  update.run('{', JOB);
  await assert.rejects(retry(w.first), { code: 'PROFILE-JOB-HELD', status: 503 });
  w.stillPaid();
  update.run(admission, JOB);
  w.verifyDelivery();
  w.restart();
  w.end('finalised');
  await w.next();
});
