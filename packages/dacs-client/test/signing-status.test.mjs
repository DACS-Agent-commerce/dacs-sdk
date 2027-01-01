import test from 'node:test';
import assert from 'node:assert/strict';
import { PURCHASE_STATUS_HELP } from '../src/purchase-status.mjs';
import { assertSigningStatus } from '../src/wallet/approval-hold.mjs';

test('the internal status map is immutable and signing checks never coerce a status', () => {
  assert.ok(Object.isFrozen(PURCHASE_STATUS_HELP));
  assert.throws(() => { PURCHASE_STATUS_HELP.extra = 'text'; }, TypeError);
  for (const payment of [false, true]) {
    const status = payment ? 'payment_handoff' : 'agreement_pending';
    assertSigningStatus(status, payment);
    assert.throws(() => assertSigningStatus(status, !payment), { code: 'approval_scope_changed' });
    for (const value of [[status], null, 0, 'toString', { toString() { assert.fail('coerced status'); } }]) {
      assert.throws(() => assertSigningStatus(value, payment), { code: 'approval_unreadable' });
    }
  }
});
