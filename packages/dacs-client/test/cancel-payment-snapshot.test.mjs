import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');

for (const changed of [true, false]) {
  test('cancellation after another transfer took the number checks the payment again, changed=' + changed, async t => {
    const w = await retainedLaneWorld(t, standIns);
    const p = await w.handOff('TEST-check-cancel');
    const hash = 'a'.repeat(64), report = 'b'.repeat(64);
    w.chainNonce++;
    let checked = false;
    const service = w.serviceWith({
      ...w.protocol,
      nativePaymentClaimed: () => false,
      cancelNativePayment: () => ({ cancelled: false, claimed: null }),
      nativePaymentRefused: () => ({ consumer: { hash, sameTerms: false } }),
      nativeIntentsSupersededBy() {
        checked = true;
        if (changed) assert.ok(w.coordinates.reportHash(p.operationId, report));
        return [hash];
      },
    }, { withStop: false });
    const answer = await service.cancel({ accountId: w.accountId, operationId: p.operationId });
    assert.ok(checked);
    assert.equal(answer.cancelled, !changed);
    assert.equal(w.operation(p).status, changed ? 'payment_handoff' : 'cancelled');
    assert.equal(w.coordinates.get(p.operationId).reportedTxHash, changed ? report : null);
    assert.equal(w.sends(), 0);
  });
}
