import { timeForPayment } from './helpers/payment-time.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { world } from './helpers/tp1-node-fixture.mjs';

test("a confirmation the node never answered is asked again for the same request, also after a restart, and an accepted answer then sends once", async t => {
const w=await world(t); w.node.mode='confirm-lost'; const first=await w.send(); assert.equal(first.error.code,'upstream_unavailable',JSON.stringify(first)); assert.equal(w.node.broadcasts.length,0);
await w.restart(); await timeForPayment(w.journal(), w.request.params[0]); w.node.mode='accept'; const sent=await w.send(); assert.equal(sent.success,true,JSON.stringify(sent)); assert.equal(w.node.broadcasts.length,1);
});

test('restart after each confirmation classification preserves refusal versus unknown', async t => {
for(const [mode,code] of [['confirm-refuse','confirm_rejected'],['confirm-lost','upstream_unavailable']]) {
  const w=await world(t); w.node.mode=mode; const first=await w.send(); assert.equal(first.error.code,code,JSON.stringify(first));
  await w.restart(); assert.equal(w.node.broadcasts.length,0,'a restart sends nothing by itself');
  await timeForPayment(w.journal(), w.request.params[0]);
  const again=await w.send(); assert.equal(again.error.code,code,'the class is recomputed from the node answer, never advanced to a send'); assert.equal(w.node.broadcasts.length,0);
}
});
