// A two-sided order keeps its place until its delivery. Its buyer can then still repeat the payment report and gets the saved answer,
// with nothing paid or signed again, while the next order uses the place.
import test from 'node:test';
import assert from 'node:assert/strict';

await import(new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href);
const { canonicalize, DACS_STANDARD_PIN, sha256Hex } = await import('@kynesyslabs/dacs');
const { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const { paidPlace } = await import('./helpers/paid-place.mjs');
const { BUYER, JOB } = await import('./helpers/reservation-accounting-fixture.mjs');

test('a repeated payment report of a delivered two-sided order gets its saved answer after a restart and the next order', async t => {
  const w = await paidPlace(t), { db } = w.f;
  assert.deepEqual(w.first.payload.profile.modules, PHASE1_MODULE_VERSIONS);
  const bytes = Buffer.from(canonicalize(w.first.payload));
  db.prepare('INSERT INTO kit_saved_requests VALUES (?, ?, ?, ?, ?, ?)').run(JOB, bytes, sha256Hex(bytes), sha256Hex('policy'),
    canonicalize({ jobId: JOB, party: BUYER.claim, role: 'buyer', admittedAt: w.f.now(),
      pin: { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS } }), w.f.now());
  w.end('finalised');
  assert.deepEqual(w.places(), [false, 1], 'a paid order without its delivery keeps its place');
  w.verifyDelivery();
  w.restart();
  w.cleanup();
  assert.deepEqual(w.places(), [true, 0]);
  assert.equal(w.f.tuples(), 1, 'the order keeps its profile');
  // The next order starts, then the first one's report is repeated: completed, with the same answer and the same single write.
  await w.next();
  assert.equal(db.prepare('SELECT COUNT(*) n FROM kit_payment_requests').get().n, 0);
  w.restart();
  const again = await w.f.reserve(await w.report());
  assert.deepEqual([again.state, again.outcome], ['completed', w.answer]);
  w.stillPaid();
});
