import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { delegatedCommandBody, pendingHandoffEntry } from '../src/dacs/delegated-commands.mjs';

const txHash = '12'.repeat(32), other = 'ab'.repeat(32), invalid = 'seller_refusal_invalid';
const cases = [
  [{ status: 409, error: 'party_vet_non_pass' }, 'party_vet_non_pass'],
  [{ status: 409, error: 'job_closed', message: 'déjà payé ' + other }, 'job_closed'],
  [{ status: 409, error: other, message: txHash }, invalid],
  [{ status: 503, error: 'another_new_code', message: other }, 'another_new_code'],
  [{ status: 409, error: { code: other } }, invalid],
  [{ status: other, message: other }, invalid],
];
const protocol = { sessionBegin: { scope: { buyer: 'buyer', seller: 'seller', jobId: 'TEST' } },
  sessionDelegation: { payload: {}, signature: 'TEST' }, sessionCommandCapability: { token: 'TEST' } };
function command(route, refusal, answer = refusal) {
  const body = delegatedCommandBody(protocol, 'TEST', route, route === paths.payments ? { txHash } : {});
  return { ...pendingHandoffEntry(protocol, body), stage: 'answered', answer: { result: { answer } }, refusal };
}
const paid = { status: 'paid', delivery: { status: 'delivery-ready' }, signedProjection: '{ "b":2, "a":1 }' };
const rows = JSON.stringify({
  refused: cases.map(([refusal]) => ({ payment: command(paths.payments, refusal), context: command(paths.context, refusal) })),
  paid: command(paths.payments, undefined, paid),
  held: command(paths.payments, { status: 503, error: 'seller_stopped', cause: 'explicit_resume_required', message: other }),
});

test('saved seller answers are stable across process restarts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'saved-answers-')), file = join(dir, 'rows');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = input => spawnSync(process.execPath, ['helpers/saved-refusal-child.mjs', file], { cwd: new URL('.', import.meta.url), input, encoding: 'utf8' });
  const writer = run(rows);
  assert.equal(writer.signal, 'SIGKILL', writer.stderr);
  const replay = () => {
    const child = run();
    assert.equal(child.status, 0, child.stderr);
    assert.equal(readFileSync(file, 'utf8'), rows);
    return JSON.parse(child.stdout);
  };
  const result = replay();
  assert.deepEqual(replay(), result);
  assert.deepEqual(result.paid, { ...paid, signedProjection: { b: 2, a: 1 } });
  assert.deepEqual([result.held, result.reask], ['saved', false]);
  await t.test('a saved Vet refusal can name only the Vet outcome', () => {
    for (const [index, [{ error }]] of cases.entries()) {
      assert.equal(result.replies[index].vet.code, error === 'party_vet_non_pass' ? error : invalid);
    }
  });
  // An ordinary order shows what phase 0 shows: the saved code and message themselves.
  await t.test('an ordinary order reads the saved code and message unchanged', () => {
    for (const [index, [{ status, error, message = '' }]] of cases.entries()) {
      for (const reader of ['ordinaryPayment', 'ordinaryBegin']) assert.deepEqual(result.replies[index][reader], { ...(error !== undefined && { code: error }), message, details: { status } });
    }
  });
  for (const reader of ['payment', 'context', 'bootstrap', 'identity', 'end', 'commitment']) {
    await t.test(reader + ' reads the saved refusal as a plain code and a fixed sentence', () => {
      for (const [index, [{ status }, code]] of cases.entries()) {
        const reply = result.replies[index][reader], message = 'the seller refused this request: ' + code;
        if (reader === 'commitment') {
          assert.equal(reply.code, 'commitment_required', reply.message);
          assert.deepEqual([reply.cause?.code, reply.cause?.reason], [code, message]);
          assert.ok(!reply.message.includes(other));
          assert.match(reply.message, status === 503 ? /run again after five minutes/ : /which is final/);
        } else {
          const details = { ...(Number.isInteger(status) ? { status } : {}), ...(reader === 'payment' ? { txHash } : {}) };
          assert.deepEqual(reply, { code, message, details });
        }
      }
    });
  }
});
