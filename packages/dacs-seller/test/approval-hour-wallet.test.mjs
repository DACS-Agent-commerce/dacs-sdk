import test from 'node:test';
import assert from 'node:assert/strict';
import { T0, outcomes, preparedWrite, settlingWorld } from './helpers/seller-node-wallet-world.mjs';

test('the wallet refuses a fresh CREATE after an hour waiting to enter its pass', async t => {
  let at = T0;
  const world = await settlingWorld(t, { clock: { now: () => at } });
  const { wallet, request } = await preparedWrite(world);
  const { approval } = await wallet.approveAhead(request);
  at += 3_599_999;
  assert.equal(approval.revision(), approval.approvalHash);
  at += 2;
  assert.equal(approval.revision(), null);
  const answer = await wallet.request(request, { approval });
  assert.equal(answer.error.code, 'not-authorized');
  await approval.release();
  assert.deepEqual(outcomes(world), ['released']);
  assert.equal(world.node.broadcasts.length, 0);
});
