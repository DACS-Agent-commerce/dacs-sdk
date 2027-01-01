import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, testBuyer } from './helpers/approval-world.mjs';

test('one approved Start gets the buyer check record signed when the seller context waits for it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'approval-context-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = await connect(join(dir, 'orders.sqlite'), testBuyer(randomBytes(32)));
  t.after(() => w.db.close());
  const { id } = w.seed('agreement_pending');
  // As sessionContextAccept does: the order comes back unresolved until the check record has its signature.
  w.config.unresolved = true;
  w.override({ vetStep({ signature }) {
    w.calls.push(signature ? 'vet signed' : 'vet');
    if (signature) w.config.unresolved = false;
    return { message: signature ? null : 'check' };
  } });
  await w.send(w.step(id), w.internal);
  assert.deepEqual(w.calls.filter(call => call !== 'chain'),
    ['begin', 'claim', 'identity', 'delegate', 'present', 'context', 'vet', 'vet signed', 'context', 'plan', 'submit']);
  assert.deepEqual(w.signed, ['begin\n', 'delegate', 'present', 'check', 'agreement']);
  assert.equal(w.get(id).status, 'awaiting_approval');
  assert.equal(w.sends.length, 0);
});
