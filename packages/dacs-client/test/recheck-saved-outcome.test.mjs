import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');

test('a concurrent close wins over an unfinished pointer lookup', async t => {
  const w = await retainedLaneWorld(t, standIns);
  const p = await w.handOff('TEST-recheck-closed');
  const hash = 'a'.repeat(64);
  assert.ok(w.coordinates.reportHash(p.operationId, hash));
  const service = w.serviceWith({
    ...w.protocol,
    async readIssuedPaymentForHandoff() {
      w.ops.transition(p.operationId, 'payment_handoff', 'cancelled');
      return { status: 'none' };
    },
  }, { withStop: false });
  const result = await w.recheck(p, service);
  assert.deepEqual(result, { operation: w.operation(p), verification: null });
  assert.equal(result.operation.status, 'cancelled');
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, hash);
  assert.equal(w.sends(), 0);
});

for (const report of [true, false]) {
  test('expiry during ' + (report ? 'report' : 'recheck') + ' returns the saved settlement without continuing delivery', async t => {
    const w = await retainedLaneWorld(t, standIns);
    const p = await w.issue('TEST-expiring-check'), tx = w.signedTransfer(p);
    await w.sendRecorded(p, tx);
    w.node.set(p, tx);
    w.chainNonce = p.expectedNonce;
    const hold = w.holdNodeRead();
    const pending = report ? w.reportPortal(p, tx.hash) : w.recheck(p);
    await Promise.race([hold.reached, pending.then(() => assert.fail('expected a node read'))]);
    w.clock += 2 * 86400000;
    hold.release();
    const answer = await pending;
    assert.equal(answer.verification.outcome, 'verified');
    assert.equal(answer.operation.status, 'settled_verified');
    assert.equal(w.operation(p).state.protocol.stage, 'seller-committed');
    assert.equal(w.sends(), 0);
    await assert.rejects(w.reportPortal(p, tx.hash), { code: 'not_found' });
  });
}
