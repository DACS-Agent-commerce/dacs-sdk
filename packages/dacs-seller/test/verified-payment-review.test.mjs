import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { nativePaymentWorld } = await import('./helpers/native-payment-wire-fixture.mjs');
const { PAYMENTS_TO_CHECK_DIRECTORY, parsePaymentsToCheck, recordPaymentToCheck, removePaymentsToCheck } = await import('../src/dacs/payments-to-check.mjs');

const at = 1_900_000_000_000;
const review = directory => {
  const [name] = readdirSync(directory);
  return parsePaymentsToCheck(readFileSync(join(directory, name)), name);
};

test('verification removes only its own review entry and leaves other reasons and times intact', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'dacs-payment-review-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const directory = join(parent, PAYMENTS_TO_CHECK_DIRECTORY), jobId = '01J8N4YV7YVYQ4DB7M8T000001';
  const one = { directory, jobId, txHash: '1'.repeat(64) }, two = { directory, jobId, txHash: '2'.repeat(64) };
  await recordPaymentToCheck({ ...one, code: 'payment-amount-mismatch', at });
  const first = review(directory), path = join(directory, readdirSync(directory)[0]);
  const inode = statSync(path).ino;
  await removePaymentsToCheck(two);
  assert.equal(statSync(path).ino, inode);
  await recordPaymentToCheck({ ...two, at: at + 1 });
  assert.equal(review(directory).payments.length, 2);
  await removePaymentsToCheck(two);
  assert.deepEqual(review(directory), first);
  await removePaymentsToCheck(two);
  assert.deepEqual(review(directory), first);
  await removePaymentsToCheck(one);
  assert.deepEqual(readdirSync(directory), []);
  writeFileSync(path, 'unreadable', { mode: 0o600 });
  await assert.rejects(removePaymentsToCheck(one), /not a valid record/);
  assert.equal(readFileSync(path, 'utf8'), 'unreadable');
});

test('a later payment for the right amount leaves the first transfer for review after restart', async t => {
  const w = await nativePaymentWorld(t, { priceDem: '2' }), p = await w.purchase();
  const directory = join(w.dataDirectory, 'seller', PAYMENTS_TO_CHECK_DIRECTORY);
  const x1 = w.node.pay({ from: w.buyerKey.address, to: p.payout.payeeAddress, amountOs: '1000000000' });
  assert.equal((await p.send(x1)).body.reason, 'payment-amount-mismatch');
  const first = review(directory);
  assert.deepEqual(first.payments.map(row => row.txHash), [x1]);
  const x2 = p.pay();
  await recordPaymentToCheck({ directory, jobId: p.jobId, txHash: x2, at: w.clock() });
  assert.deepEqual(review(directory).payments.map(row => row.txHash), [x1, x2]);
  const answer = await p.send(x2);
  assert.equal(answer.body.status, 'payment-evidenced', answer.text);
  assert.equal(answer.body.settlementId, 'demos:' + x2);
  assert.deepEqual(review(directory), first);
  await w.restart();
  assert.deepEqual(review(directory), first);
});
