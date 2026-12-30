import test from 'node:test';
import assert from 'node:assert/strict';
import { payHost } from './helpers/display-pay.mjs';

for (const [mode, code] of [
  ['stopped', 'writes_stopped'], ['disconnected', 'profile_not_admitted'], ['denied', 'paid_send_not_authorized'],
  ['authorized', null],
]) {
  test('the public Pay permit is ' + mode + ' after the saved handout', async t => {
    const w = payHost(t, ':memory:'), input = w.input();
    const authorize = w.ports.authorizePaidSend;
    w.ports.authorizePaidSend = (request, limit) => {
      const permit = authorize(request, limit);
      w.host[mode] = true;
      return mode === 'denied' ? null : permit;
    };
    w.host.stopped = true;
    await assert.rejects(w.send(input), { code: 'writes_stopped' });
    assert.equal(w.ops.history(w.id).some(e => e.type === 'approval_step_claimed'), false);
    w.host.stopped = false;
    if (code) await assert.rejects(w.send(input), { code });
    else assert.equal((await w.send(input)).code, 'done');
    assert.deepEqual(w.calls, [['sign', 'test approval'], ['permit', '3800000000', 'payment_handoff', 2],
      ...(code ? [] : [['sendTransaction', true, true, true, 2]])]);
    assert.equal(w.get(w.id).status, code ? 'payment_handoff' : 'payment_uncertain');
    if (mode === 'stopped') assert.equal(w.get(w.id).state.protocol.sellerSuspension.cause, code);
    assert.equal(w.show(w.id).payment.state, 'possible');
    assert.equal(w.prompt(w.id), null);
    assert.equal(w.ops.history(w.id).filter(e => e.type === 'approval_step_claimed').length, 1);
  });
}
