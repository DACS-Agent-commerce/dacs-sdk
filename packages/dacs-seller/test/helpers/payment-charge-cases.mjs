// Saved seller payments at the boundary between the SQLite commit and the wire reservation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { requestNonceKey } from '../../src/dacs/seller-reservation-accounting.mjs';
import { SellerTransportError } from '../../src/dacs/seller-transport-auth.mjs';

const reservation = (w, key) => w.db.prepare('SELECT * FROM kit_reservations WHERE key = ?').get(key);
export function paymentChargeCases({ order, paymentState, payload, body, charge }) {
  test('a refused buyer payment keeps its nonce across another reservation', async t => {
    const w = await order(t), { store } = w.wire;
    const request = { ...payload, nonce: Buffer.alloc(24, 37).toString('base64url') };
    await assert.rejects(charge(store, request, () => { throw new SellerTransportError('seller_effect_pending', 503); }, body),
      { code: 'seller_effect_pending' });
    assert.equal(reservation(w, requestNonceKey(request)).state, 'refused');
    const before = paymentState(w);
    await assert.rejects(charge(store, request, () => assert.fail('the buyer nonce remains held'), body), { code: 'peer_request_replayed' });
    assert.deepEqual(paymentState(w), before);
  });
}
