import test from 'node:test';
import assert from 'node:assert/strict';
import { completeWireEffect } from '@kynesyslabs/dacs/wire';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { accountingFixture, T0, JOB, JOB2, PAYMENTS } from './helpers/reservation-accounting-fixture.mjs';
import { holdReleaseProbes } from './helpers/hold-release-probes.mjs';

holdReleaseProbes({ accountingFixture, completeWireEffect });

test('a retired paid job answers its stored payment result again after restart', async t => {
  let session = null;
  const f = await accountingFixture(t, { contextSessionState: () => session });
  const input = await f.payment();
  const outcome = { status: 200, text: '{"status":"paid"}' };
  completeWireEffect(f.journal, await f.reserve(input), outcome);
  session = 'finalised'; f.setTime(T0 + 7200000);
  const store = sellerStoreInternals(f.store());
  store.transaction(() => store.retireSlotsWithin(f.now(), JOB));
  assert.equal(f.db.prepare('SELECT job_retired FROM kit_slot_retirements WHERE job = ?').get(JOB).job_retired, 1);
  assert.equal(f.jobRows().length, 0); assert.equal(f.tuples(), 0);
  session = null; f.reopen();
  const snapshot = () => ({ rows: f.rows(), holds: f.holds(), jobs: f.jobRows(), payments: f.payments(), files: f.files() });
  const before = snapshot();
  const retry = await f.reserve(await f.payment());
  assert.equal(retry.state, 'completed'); assert.deepEqual(retry.outcome, outcome);
  assert.deepEqual(f.payments(), before.payments); assert.deepEqual(f.holds(), before.holds);
  assert.equal(f.jobRows().length, 0);
});

for (const kept of [true, false]) test(`a payment attempt that ended ${kept ? 'with work left keeps' : 'with nothing left frees'} its job`, async t => {
  let session = null;
  const asked = [];
  const f = await accountingFixture(t, { maxJobs: 1, contextSessionState: ({ jobId }) => jobId === JOB ? session : null,
    retainsUnfinishedWork: target => { asked.push(target); return kept; } });
  completeWireEffect(f.journal, await f.reserve(await f.payment()), null);
  session = 'finalised'; f.setTime(T0 + 7200000);
  const store = sellerStoreInternals(f.store());
  store.transaction(() => store.retireSlotsWithin(f.now(), JOB));
  assert.deepEqual(asked, [{ jobId: JOB, path: PAYMENTS }]);
  if (!kept) {
    // The order is committed, so it keeps its place until its payment is answered and delivered.
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM kit_slot_retirements WHERE job_retired = 1').get().n, 0);
    completeWireEffect(f.journal, await f.reserve(await f.payment()), { status: 200, text: '{"status":"payment-evidenced","delivery":{"status":"delivered"}}' });
    f.setTime(T0 + 2 * 7200000);
    store.transaction(() => store.retireSlotsWithin(f.now(), JOB));
  }
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM kit_slot_retirements WHERE job_retired = 1').get().n, kept ? 0 : 1);
  assert.equal(f.tuples(), kept ? 1 : 0, 'the purchase tuple stays with unfinished work');
  assert.equal(f.store().jobSlotReleased(JOB), !kept);
  const next = async () => f.reserve(await f.admit(f.payload({ jobId: JOB2 })));
  if (kept) await assert.rejects(next(), { code: 'peer_job_capacity', status: 503 });
  else assert.equal((await next()).state, 'new');
});
