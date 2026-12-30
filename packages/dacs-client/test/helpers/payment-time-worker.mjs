import assert from 'node:assert/strict';
import { connect } from './payment-time-world.mjs';

performance.now = () => 0;
const [file, id, at, action] = process.argv.slice(2);
const w = connect(file, Number(at), true);
w.request = w.auth(id);
const stop = () => process.kill(process.pid, 'SIGKILL');
if (action === 'before') {
  const transition = w.ops.transition;
  w.ops.transition = (...args) => { transition(...args); stop(); };
}
if (action === 'offer') {
  const result = await w.offer();
  assert.ok(result.payload);
  assert.equal(result.payLeftMs, 1);
} else if (action === 'challenge') {
  await w.service.issueApprovalChallenge({ ...w.request, address: w.wallet });
} else if (action === 'unrelated') {
  w.db.prepare('INSERT INTO challenges (id,nonce,purpose,account_id,binding,message,issued_at,expires_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('TEST-other', 'TEST-other', 'approve-purchase', 'TEST-other', '{', 'TEST', 'unknown', 'unknown');
} else if (action === 'ahead') {
  assert.equal(w.row().status, 'awaiting_approval');
  w.ops.record(id, 'commitment_recheck_refused');
} else if (action === 'fresh' || action === 'limited') {
  const result = await w.service.approve({ ...w.request, challengeId: 'TEST-id', signature: 'TEST-signature' });
  assert.ok(result.payload);
  assert.equal(result.payLeftMs, action === 'fresh' ? 900_000 : 420_000);
  assert.equal(w.consumed, 1);
} else if (action === 'elapsed') {
  await assert.rejects(w.offer(), { code: 'invalid_state', message: 'purchase is expired' });
  assert.equal(w.row().status, 'expired');
} else if (action === 'record') {
  assert.equal(w.row().status, 'approved');
  w.ops.record(id, 'handoff_refused', { reason: 'payment_terms_cancelled' });
} else if (action === 'boundary') {
  const result = await w.offer();
  assert.ok(result.payload);
  assert.equal(result.payLeftMs, 420_000);
  assert.equal(w.count(), 1);
} else if (action === 'late-challenge') {
  await assert.rejects(w.service.issueApprovalChallenge({ ...w.request, address: w.wallet }), { code: 'payment_time_too_short' });
} else if (action === 'late-approval') {
  const result = await w.service.approve({ ...w.request, challengeId: 'TEST-id', signature: 'TEST-signature' });
  assert.equal(result.refused, 'payment_time_too_short');
} else if (action === 'short') {
  const result = await w.offer();
  assert.deepEqual([result.refused, result.payload, w.count()], ['payment_time_too_short', null, 0]);
} else if (action === 'handoff') {
  assert.ok((await w.offer()).payload);
  assert.equal(w.count(), 1);
} else if (action === 'expire') {
  assert.equal(w.service.portalOperation(id, w.request.token).status, 'expired');
} else if (action === 'approve-stepback') {
  w.time = Number(at) + 600_000;
  assert.equal(w.status(), 'awaiting_approval');
  w.time = Number(at);
  w.beforeSave = stop;
  await w.service.approve({ ...w.request, challengeId: 'TEST-id', signature: 'TEST-signature' });
  assert.fail('approval did not reach handoff');
} else if (action === 'approve') {
  w.beforeSave = stop;
  await w.service.approve({ ...w.request, challengeId: 'TEST-id', signature: 'TEST-signature' });
  assert.fail('approval did not reach handoff');
} else {
  assert.deepEqual(await w.close(), { closed: true });
}
stop();
