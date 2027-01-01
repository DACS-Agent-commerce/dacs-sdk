import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');

for (const reason of ['unspecified sameTerms', 'earlier deferred nonce', 'handoff count changed', 'unissued count changed']) {
  test('ordinary cancellation with ' + reason + ' frees the slot once', async t => {
    const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
    const { operationId } = await w.handOff('TEST-first');
    await w.restart();
    const request = { accountId: w.accountId, operationId };
    const protocol = { ...w.protocol };
    const service = w.serviceWith(protocol, { withStop: false });
    const cancel = () => service.cancel(request);
    const update = () => w.db.prepare('UPDATE write_coordinates SET handoffs=handoffs+1 WHERE operation_id=?').run(operationId);
    if (reason === 'unissued count changed') {
      let counted = false;
      protocol.cancelNativePayment = async () => {
        if (!counted) { counted = true; update(); }
        return { cancelled: true };
      };
      assert.equal((await cancel()).cancelled, false);
      assert.equal(w.ops.get(w.accountId, operationId).status, 'payment_handoff');
      assert.equal(w.ops.history(operationId).some(e => e.type === 'cancelled'), false);
      await assert.rejects(w.handOff('TEST-blocked', { createNonce: w.chainNonce + 1, listingId: 'TEST-blocked-listing' }),
        { code: 'unresolved_payment' });
    } else {
      w.chainNonce++;
      if (reason === 'earlier deferred nonce') w.ops.record(operationId, 'cancel_deferred', { reason: 'older record', usedNonce: w.chainNonce });
      protocol.cancelNativePayment = async () => ({ cancelled: false, claimed: null });
      protocol.nativePaymentRefused = async () => ({ consumer: {
        hash: '8'.repeat(64), sameTerms: reason === 'unspecified sameTerms' ? undefined : false,
      } });
      let proven = false, counted = false;
      protocol.nativeIntentsSupersededBy = async () => {
        if (!proven) return [];
        if (reason === 'handoff count changed' && !counted) { counted = true; update(); }
        return ['9'.repeat(64)];
      };
      assert.equal((await cancel()).cancelled, false);
      assert.equal(w.ops.get(w.accountId, operationId).status, 'payment_handoff');
      proven = true;
      // The proof read covers the copies known when it started. Another copy handed out meanwhile needs a new read.
      if (reason === 'handoff count changed') {
        assert.equal((await cancel()).cancelled, false);
        assert.equal(w.ops.get(w.accountId, operationId).status, 'payment_handoff');
      }
    }
    assert.equal((await cancel()).cancelled, true);
    await w.restart();
    assert.equal(w.ops.get(w.accountId, operationId).status, 'cancelled');
    assert.equal(w.ops.history(operationId).filter(e => e.type === 'cancelled').length, 1);
    const next = await w.handOff('TEST-next', { createNonce: w.chainNonce + 1, listingId: 'TEST-next-listing' });
    assert.notEqual(operationId, next.operationId);
  });
}
