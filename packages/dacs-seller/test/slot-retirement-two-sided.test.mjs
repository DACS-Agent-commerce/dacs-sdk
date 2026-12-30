import test from 'node:test';
import assert from 'node:assert/strict';
import { completeWireEffect, inspectWireOperation } from '@kynesyslabs/dacs/wire';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { accountingFixture, JOB, JOB2, PAYMENT_TX, T0 } from './helpers/reservation-accounting-fixture.mjs';

const HOUR = 3600000;
const NEXT_JOB = '01' + 'Z'.repeat(24);

test('a saved finalised session with an empty live read returns units and keeps the committed order', async t => {
  const f = await accountingFixture(t, { maxJobs: 1, retainsCommitmentWork: () => true, contextSessionState: () => null });
  const request = await f.admit();
  const port = sellerStoreInternals(f.store());
  port.transaction(() => f.store().boundCapacity.allocateWithin(request.payload));
  completeWireEffect(f.journal, await f.reserve(request), { status: 200, text: '{}' });
  f.db.prepare("INSERT INTO kit_terminal_closures VALUES (?, 'finalised', ?, 'cleanup')").run(JOB, T0);
  f.setTime(T0 + 2 * HOUR);
  f.reopen();
  const capacity = f.store().boundCapacity;
  assert.ok(capacity.capacityReport().allotted > 0);
  capacity.releaseTerminalAllocations();
  assert.equal(capacity.capacityReport().allotted, 0);
  await assert.rejects(f.reserve(await f.admit(f.payload({ jobId: JOB2 }))), { code: 'peer_job_capacity', status: 503 });
  assert.equal(f.store().jobSlotReleased(JOB), false);
});

test('a retired payment distinguishes a fresh rival transfer from its recorded answer across restart', async t => {
  let session = null;
  const f = await accountingFixture(t, { contextSessionState: () => session, keepsPurchase: () => true,
    wireOperationView: target => {
      const view = inspectWireOperation(f.journal, target);
      return { ...view, delivered: view.state === 'completed' };
    } });
  const outcome = { status: 200, text: '{"status":"delivered"}' };
  completeWireEffect(f.journal, await f.reserve(await f.payment()), outcome);
  session = 'settle-failed';
  f.setTime(T0 + 2 * HOUR);
  const port = sellerStoreInternals(f.store());
  port.transaction(() => port.retireSlotsWithin(f.now(), JOB));
  f.reopen();
  assert.equal(f.store().jobSlotReleased(JOB), true);
  const before = { rows: f.rows(), files: f.files() };
  await assert.rejects(f.reserve(await f.payment(JOB, {}, PAYMENT_TX)), { code: 'payment_already_recorded', status: 409 });
  assert.deepEqual({ rows: f.rows(), files: f.files() }, before);
  assert.deepEqual((await f.reserve(await f.payment())).outcome, outcome);
});
