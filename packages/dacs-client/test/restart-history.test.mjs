import test from 'node:test';
import assert from 'node:assert/strict';
import { check, stopped, store, open, start, view, seeded } from './helpers/restart-process.mjs';

for (const status of ['payment_handoff', 'payment_uncertain']) {
  test('missing coordinates keep cancellation held in every format at ' + status, async t => {
    for (const format of [null, 'separate-start/v1']) {
      const { path, request } = seeded(t, 'payment', {}, format);
      await start(t, path, 'kill-payment_handoff').kill(request);
      if (status === 'payment_uncertain') await start(t, path, 'kill-payment_uncertain').kill(request);
      const current = open(t, path), before = current.status(request);
      assert.equal(before.operation.status, status);
      assert.equal(before.coordinates, null);
      const result = await current.service.cancel(request);
      assert.equal(result.cancelled, false);
      assert.equal(result.message, `Do not pay again. The saved details of this payment are missing, so it can't be checked here. It may have been sent. Your wallet stays held for this order. Contact the seller and give them this purchase ID: ${request.operationId}.`);
      await start(t, path, 'kill-close').kill(request);
      const next = open(t, path), after = next.status(request);
      assert.equal(after.operation.status, status);
      assert.deepEqual(after.history.slice(before.history.length).map(e => e.type), []);
      assert.equal(after.coordinates, null);
      assert.deepEqual(current.counted, { reads: 0, commitment: 0, sends: 0, signs: 0, handoffs: 0 });
    }
  });
}

for (const closed of [false, true]) {
  test('two creation events keep restart guidance pending on a ' + (closed ? 'closed' : 'pending') + ' purchase', async t => {
    const path = store(t), first = start(t, path, closed ? 'duplicate-closed' : 'duplicate');
    const { request } = await first.next();
    await first.kill('exit');
    const current = open(t, path), events = () => current.ops.history(request.operationId);
    const before = events();
    assert.deepEqual(before.map(e => [e.seq, e.type]), [[1, 'created'], [2, 'created'], ...(closed ? [[3, 'cancelled']] : [])]);
    view(current, request, 'lookAgain', check);
    const result = await current.service.cancel(request);
    assert.equal(result.stoppedAfterRestart, 'lookAgain');
    assert.equal(result.cancelled, closed);
    assert.deepEqual(events(), before);
  });
}

test('a saved cancellation still needs readable evidence to offer Start', async t => {
  const options = { afterWrite(event) { if (event === 'cancelled') options.fail = 'holder'; } };
  const { second, request, path } = seeded(t, 'sign', options);
  const result = await second.service.cancel(request);
  assert.equal(result.operation.status, 'cancelled');
  assert.equal(result.cancelled, true);
  assert.equal(result.stoppedAfterRestart, 'lookAgain');
  await start(t, path, 'kill-close').kill(request);
  const next = open(t, path);
  view(next, request, 'start', stopped);
  assert.equal(next.ops.history(request.operationId).filter(e => e.type === 'cancelled').length, 1);
});
