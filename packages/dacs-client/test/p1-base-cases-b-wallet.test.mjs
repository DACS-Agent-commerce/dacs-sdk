import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { contentHash } from '@kynesyslabs/dacs';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const skip = !existsSync(new URL('./helpers/payment-time-world.mjs', import.meta.url)) && 'requires the private payment clock';

test('P1.6 expiry during the wallet lane read must leave the one-time guard unissued', { skip }, async t => {
  const standIns = installRetainedReadbackStandIns();
  const { retainedLaneWorld, NOW } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
  t.mock.method(performance, 'now', () => 0);
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const purchase = await w.handOff('TEST-guard-clock');
  const { operationId } = purchase;
  const row = () => w.ops.get(w.accountId, operationId);

  // Model a retained two-sided handoff with a 15-minute signing limit and a 30-minute agreement.
  const terms = row().terms;
  terms.protocol.partyCheck = 'two-sided';
  const hash = contentHash(terms);
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), hash, operationId);
  w.db.prepare('UPDATE approvals SET terms_hash = ? WHERE operation_id = ?').run(hash, operationId);

  const hold = w.holdJournalGet();
  const pending = w.service.nativePaymentLane(purchase);
  await Promise.race([hold.reached, pending]);
  w.clock = NOW + 900_000;
  hold.release();
  await assert.rejects(pending, { code: 'pay_time_over' });
  assert.equal(row().status, 'payment_handoff');
  assert.equal(row().state.protocol.nativePaymentLaneIssued, undefined);
  assert.equal(w.ops.history(operationId).some(e => e.type === 'protocol_native_wallet_guard_issued'), false);
  assert.ok(w.coordinates.get(operationId));
  assert.equal(w.counters.broadcasts, 0);
});
