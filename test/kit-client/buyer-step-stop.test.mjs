import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

test('host stop prevents a proof lookup or interrupts it before Agreement text or a signature is saved', async t => {
  const w = await world(t);
  const { request } = await w.plan();
  const reads = w.reads;
  w.stopped = true;
  await assert.rejects(async () => w.text(), { code: 'writes_stopped' });
  assert.equal(w.reads, reads);

  w.stopped = false;
  w.onReceipt = () => { w.stopped = true; };
  await assert.rejects(async () => w.text(), { code: 'writes_stopped' });
  w.onReceipt = undefined;
  w.stopped = false;
  assert.deepEqual(await w.text(), request);
  const sig = w.sign(request);
  w.onReceipt = () => { w.stopped = true; };
  await assert.rejects(async () => w.submit(sig), { code: 'writes_stopped' });
  assert.equal(w.get().state.protocol.signatures, undefined);
  assert.deepEqual([w.claims, w.writes], [0, 0]);

  w.onReceipt = undefined;
  w.stopped = false;
  await w.submit(sig);
  await w.reopen();
  w.unreadable = true;
  await w.submit();
  assert.deepEqual([w.signatures, w.claims, w.writes, w.resumes], [1, 1, 1, 1]);
});
