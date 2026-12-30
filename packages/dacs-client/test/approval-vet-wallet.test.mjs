import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, testBuyer } from './helpers/approval-world.mjs';

test('approved Start delivers the original wallet hex to the shared Vet step', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'approval-vet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const buyer = testBuyer(randomBytes(32));
  const w = await connect(join(dir, 'orders.sqlite'), buyer);
  t.after(() => w.db.close());
  const { id } = w.seed('agreement_pending');
  const message = 'dacs-composite:v1:' + 'a'.repeat(64);
  const answers = [];
  w.override({ vetStep({ signature }) {
    if (signature === undefined) return { message };
    answers.push(signature);
    return { message: null };
  } });
  await w.send(w.step(id), w.internal);
  assert.deepEqual(answers, [buyer.sign(message)]);
  assert.deepEqual(w.signed, ['begin\n', 'delegate', 'present', message, 'agreement']);
  assert.equal(w.sends.length, 0);
});
