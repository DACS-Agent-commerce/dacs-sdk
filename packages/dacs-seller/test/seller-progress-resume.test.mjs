import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { delivered, paymentStore } from './helpers/payment-command-store.mjs';

const refused = { code: 'session_scope_refused', status: 403 };

function stopped(t) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-commands-')), path = join(dir, 'seller.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, ['--experimental-vm-modules',
    fileURLToPath(new URL('./helpers/prepared-payment-stop.mjs', import.meta.url)), path], { timeout: 15000 });
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  const host = paymentStore(path), { controls, db, row } = host;
  t.after(() => db.close());
  assert.equal(row('payment').state, 'completed');
  assert.equal(JSON.parse(row('payment').text).result.answer.reason, 'payment_in_progress');
  const decision = () => db.prepare('SELECT * FROM delivery').get();
  assert.equal(decision().disposition, 'prepared');
  controls.retained = pointer => decision().disposition === 'prepared' && decision().hash === pointer.hash ? pointer : null;
  controls.dispatch = () => {
    assert.equal(db.prepare("UPDATE delivery SET disposition='sending' WHERE disposition='prepared'").run().changes, 1);
    return delivered;
  };
  return host;
}

test('the exact payment resumes once after a stop with a saved progress answer', async t => {
  const { ask, calls, controls, row } = stopped(t);
  const original = row('payment');
  controls.prepare = () => { throw new Error('TEST waiting for the envelope'); };
  await assert.rejects(ask('first'), /waiting for the envelope/);
  controls.prepare = () => {};
  assert.equal((await ask('next')).status, 200);
  assert.equal(row('payment').resumedBy, 'next');
  assert.equal((await ask('payment', false)).text, original.text);
  await assert.rejects(ask('first'), refused);
  await assert.rejects(ask('another'), refused);
  assert.deepEqual(calls, ['next']);
});

test('the saved progress answer belongs to its session, job, buyer and wire attempt', async t => {
  const { ask, calls, controls, db, row } = stopped(t);
  const original = row('payment');
  for (const [field, other] of [['capabilityDigest', 'other'], ['generation', 2], ['jobId', 'other'],
    ['wireBody', JSON.stringify({ ...JSON.parse(original.wireBody), payerPayingKey: 'other' })],
    ['text', JSON.stringify({ result: { answer: { status: 'held', reason: 'other' } } })]]) {
    const save = db.prepare(`UPDATE delegated_command_requests SET ${field} = ? WHERE requestId = 'payment'`);
    save.run(other);
    await assert.rejects(ask('resume'), refused);
    save.run(original[field]);
  }
  controls.inspect = () => ({ state: 'ended', requestHash: 'other' });
  await assert.rejects(ask('resume'), refused);
  assert.deepEqual(calls, []);
  assert.equal(row('resume'), undefined);
});
