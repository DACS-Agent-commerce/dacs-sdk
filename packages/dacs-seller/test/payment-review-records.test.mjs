import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePaymentsToCheck, recordPaymentToCheck, removePaymentsToCheck, reviewMissingDeliveries } from '../src/dacs/payments-to-check.mjs';

function review(t) {
  const parent = mkdtempSync(join(tmpdir(), 'seller-review-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const directory = join(parent, 'payments-to-check');
  const payment = { directory, jobId: '01J8N4YV7YVYQ4DB7M8T000001', txHash: 'a'.repeat(64), at: 1000 };
  const read = () => {
    const [name] = readdirSync(directory);
    return parsePaymentsToCheck(readFileSync(join(directory, name)), name).payments;
  };
  return { payment, read };
}

test('a damaged transaction hash cannot make an existing operator record unreadable', async t => {
  const { payment, read } = review(t);
  await recordPaymentToCheck(payment);
  const original = read();
  for (const txHash of ['damaged', null, ['b'.repeat(64)]]) {
    await assert.rejects(recordPaymentToCheck({ ...payment, txHash, code: 'delivery-record-missing' }), /invalid payment review hash/);
    assert.deepEqual(read(), original);
  }
});

test('startup keeps the specific transfer reason even after the hourly refresh is due', async t => {
  const { payment, read } = review(t);
  const missing = { ...payment, code: 'delivery-record-missing' };
  const refusal = { ...payment, code: 'payment-amount-mismatch' };
  await recordPaymentToCheck(missing);
  await recordPaymentToCheck(refusal);
  const expected = read();
  assert.equal(expected[0].code, refusal.code);
  for (const at of [payment.at + 1, payment.at + 3_600_000]) {
    assert.equal(await recordPaymentToCheck({ ...missing, at }), true);
    assert.deepEqual(read(), expected);
  }
});

test('only the settled transfer gets a missing delivery warning when two were reported', async () => {
  const jobId = '01J8N4YV7YVYQ4DB7M8T000001', paid = 'b'.repeat(64), refused = 'a'.repeat(64);
  const claims = [refused, paid].map(tx => ({ jobId, tx }));
  const db = { prepare: () => ({ iterate: () => claims }) };
  const listed = [];
  const check = outcome => reviewMissingDeliveries({
    db, stopped: () => false, hasRestoredDelivery: () => false,
    inspectPayment: () => ({ state: 'completed', outcome }),
    recordReview: entry => listed.push(entry),
  });
  await check({ status: 200, text: JSON.stringify({ status: 'payment-evidenced', settlementId: 'demos:' + paid }) });
  assert.deepEqual(listed.splice(0), [{ jobId, txHash: paid, code: 'delivery-record-missing' }]);
  await check({ status: 200, text: '{}' });
  assert.deepEqual(listed.map(row => row.txHash), [refused, paid]);
});

test('payment verification during another hold keeps the recorded disagreement until delivery is ready', async t => {
  const { payment, read } = review(t);
  const other = { ...payment, txHash: 'b'.repeat(64) };
  await recordPaymentToCheck({ ...payment, code: 'delivery-reads-differ' });
  await recordPaymentToCheck(other);
  const [disagreement, refusal] = read();
  await removePaymentsToCheck({ ...payment, deliveryPending: true });
  assert.deepEqual(read(), [disagreement, refusal]);
  await removePaymentsToCheck({ ...other, deliveryPending: true });
  assert.deepEqual(read(), [disagreement]);
  await recordPaymentToCheck(other);
  await removePaymentsToCheck({ ...payment, deliveryPending: false });
  assert.deepEqual(read(), [refusal]);
});
