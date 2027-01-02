import test from 'node:test';
import assert from 'node:assert/strict';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

installRetainedReadbackStandIns();
const { compositionWorld } = await import('./helpers/public-composition-world.mjs');

for (const status of ['payment_handoff', 'payment_uncertain']) {
  for (const missing of ['profile', 'nativePayment', 'substrate', 'listing']) {
    test('Public cancellation keeps a negotiated ' + status + ' held without ' + missing, async t => {
      setPurchaseAdmission('testnet-tp1');
      t.after(() => setPurchaseAdmission('held'));
      const w = await compositionWorld(t, { nonceSlotProof: 'account' });
      const protocolTerms = { ...w.nativeTerms, substrate: 'source-pinned-native-rfq' };
      delete protocolTerms[missing];
      const protocol = missing === 'listing' ? {} : { listing: { pricing: { kind: 'negotiable' } } };
      const { operation } = w.seed({ key: 'TEST-partial-' + missing, status, protocolTerms, state: { protocol },
        handoff: missing !== 'listing' });
      const before = w.rows(), checks = w.counters.buyerAccess;
      const request = { accountId: operation.accountId, operationId: operation.id };
      const result = await w.service.cancel(request);
      assert.equal(result.cancelled, false);
      assert.equal(result.operation.status, status);
      assert.equal(w.counters.buyerAccess, checks + 1);
      assert.equal(w.rows(), before);
    });
  }
}
