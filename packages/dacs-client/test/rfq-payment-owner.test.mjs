import assert from 'node:assert/strict';
import test from 'node:test';
import { sent, world } from './helpers/rfq-payment-world.mjs';
import { lane, handed, pageWallet } from './helpers/rfq-page-wallet.mjs';

test('Only the program that handed out the request may take its guard on the original connection', async t => {
  const f = await world(t), { w, request } = await handed(f);
  const other = { ...w, service: w.newProgram() };
  await assert.rejects(lane(f, other), { code: 'native_payment_lane_held' });
  assert.equal(w.events('protocol_native_wallet_guard_issued').length, 0);
  assert.deepEqual(sent(f), [0, 0, 0]);
  const answer = await pageWallet(f, w, request);
  assert.equal(answer.success, true);
  assert.equal(w.events('protocol_native_wallet_guard_issued').length, 1);
  assert.deepEqual(sent(f), [1, 1, 1]);
});
