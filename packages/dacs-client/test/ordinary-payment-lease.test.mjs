import test from 'node:test';
import assert from 'node:assert/strict';
import { spiedWorld } from './helpers/node-wallet-signing-spy.mjs';

for (const timestamp of [true, false]) {
  test(`ordinary outward payment with${timestamp ? '' : 'out'} a prepared timestamp needs no purchase clock`, async t => {
    const w = await spiedWorld(t);
    if (!timestamp) delete w.request.params[0].content.timestamp;
    const result = await w.send();
    assert.equal(result.success, true, result.error?.code);
    assert.deepEqual([w.signsInsideSign, w.node.confirms.length, w.node.broadcasts.length], [1, 1, 1]);
  });
}
