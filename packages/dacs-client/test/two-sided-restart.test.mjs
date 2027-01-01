await import('../../../test/wire/privateProfile.mjs');
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const { world, handoutReads, refusalFor } = await import('./helpers/two-sided-service.mjs');

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-restart-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

function writer(t) {
  const child = fork(new URL('./helpers/two-sided-worker.mjs', import.meta.url), [], { execArgv: [] });
  const exit = once(child, 'exit');
  t.after(async () => { child.kill(); await exit; });
  async function send(input) {
    const reply = once(child, 'message');
    if (typeof input === 'function') input();
    else if (input) child.send(input);
    return (await Promise.race([reply, exit]))[0];
  }
  return { send, exit };
}

test('two handouts and an owner cancellation serialize on the latest purchase', async t => {
  const dir = directory(t);
  const a = writer(t), b = writer(t);
  for (let i = 0; i < 24; i++) {
    const path = join(dir, i + '.sqlite');
    const w = world(t, path);
    const { id } = w.seed();
    const other = i % 2 ? 'cancel' : 'end';
    const first = i < 20 ? null : i < 22 ? a : b;
    const order = worker => !first ? undefined : worker === first ? 'first' : 'second';
    assert.deepEqual(await Promise.all([a.send({ path, id, action: 'pay', order: order(a) }),
      b.send({ path, id, action: other, order: order(b) })]), ['ready', 'ready']);
    const go = worker => worker === b && other === 'cancel' ? () => writeFileSync(path + '.cancel', '') : 'go';
    if (first) assert.equal(await first.send(go(first)), 'locked');
    const [payment, closing] = await Promise.all([a.send(first !== a && go(a)), b.send(first !== b && go(b))]);
    const handed = w.get().status === 'payment_handoff';
    if (first) assert.equal(handed, first === a);
    assert.equal(Boolean(w.coordinates.get(id)), handed);
    const ends = w.ops.history(id).filter(e => ['payment_handoff', 'cancelled'].includes(e.type));
    assert.equal(ends.length, 1, JSON.stringify({ i, status: w.get().status, payment, closing }));
    if (handed) {
      assert.equal(payment.payload, true, JSON.stringify({ i, payment, closing }));
      if (other === 'end') assert.deepEqual(closing, { payload: false, calls: 1 });
      else assert.equal(closing.cancelled, false);
    } else {
      assert.equal(w.get().status, 'cancelled');
      assert.deepEqual(payment, { error: 'invalid_state' });
      if (other === 'end') assert.equal(closing.refused, 'admission_ended');
      else assert.equal(closing.cancelled, true);
    }
  }
});

test('each committed step survives loss of its process before the reply', async t => {
  const dir = directory(t);
  const path = join(dir, 'purchase.sqlite');
  const w = world(t, path);
  const { id } = w.seed('awaiting_approval');
  async function stop(action, cut) {
    const child = writer(t);
    await child.send({ path, id, action, cut });
    assert.deepEqual(await child.exit, [null, 'SIGKILL']);
  }
  await stop('challenge', 'challenge');
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM challenges').get().n, 1);
  await stop('approve', 'approved');
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM approvals').get().n, 1);
  assert.equal(w.get().status, 'approved');
  assert.equal(w.coordinates.get(id), null);
  await stop('pay', 'payment_handoff');
  w.remove();
  const restarted = writer(t);
  const view = await restarted.send({ path, id, action: 'read' });
  assert.equal(view.status, 'payment_handoff');
  assert.equal(view.calls, 0);
  assert.doesNotMatch(view.next, /Nothing was paid/);
  assert.ok(w.status().approvalUrl);
  assert.deepEqual(await restarted.send({ path, id, action: 'repeat' }), { payload: false, refused: 'native_payment_already_issued', calls: 0 });
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM write_coordinates').get().n, 1);
  assert.equal(w.ops.history(id).filter(e => e.type === 'payment_handoff').length, 1);
  await stop('cancel', 'cancelled');
  assert.equal((await restarted.send({ path, id, action: 'read' })).status, 'cancelled');
  assert.equal(w.ops.history(id).at(-1).data.sourceCancelProof.payloadHash, w.coordinates.get(id).payloadHash);
});

test('expiry and unpaid closure are durable and issue no payment on restart', async t => {
  const dir = directory(t);
  for (const [action, cut] of [['end', 'cancelled'], ['expire', 'expired']]) {
    const path = join(dir, action + '.sqlite');
    const w = world(t, path);
    const { id } = w.seed();
    const child = writer(t);
    await child.send({ path, id, action, cut });
    assert.deepEqual(await child.exit, [null, 'SIGKILL']);
    const restarted = writer(t);
    assert.equal((await restarted.send({ path, id, action: 'read' })).status, cut);
    assert.deepEqual(await restarted.send({ path, id, action: 'repeat' }), { error: 'invalid_state' });
    assert.equal(w.coordinates.get(id), null);
    assert.equal(w.ops.history(id).filter(e => e.type === cut).length, 1);
  }
});

test('each saved handout refusal survives a process exit before delivery', async t => {
  const dir = directory(t);
  let worker = writer(t);
  for (const port of handoutReads) {
    const path = join(dir, port + '.sqlite');
    const w = world(t, path), { id } = w.seed();
    const [code, text] = refusalFor(port);
    const input = { path, id, action: 'refuse', port };
    await worker.send({ ...input, answer: port === 'closeUnpaid' ? 'after write' : 'throw', cut: 'refusal' });
    assert.deepEqual(await worker.exit, [null, 'SIGKILL'], port);
    assert.deepEqual(w.ops.history(id).map(e => e.type), ['created', 'handoff_refused']);
    assert.equal(w.ops.history(id).at(-1).data.reason, code);
    worker = writer(t);
    for (const answer of ['throw', 'unreadable', 'late']) {
      assert.deepEqual(await worker.send({ ...input, answer }), [code, text, null, 'approved'], port);
    }
    assert.equal(w.get().status, 'approved');
    assert.equal(w.coordinates.get(id), null);
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM approvals').get().n, 1);
    assert.deepEqual(w.ops.history(id).slice(1).map(e => [e.type, e.data.reason]), Array(4).fill(['handoff_refused', code]));
  }
});
