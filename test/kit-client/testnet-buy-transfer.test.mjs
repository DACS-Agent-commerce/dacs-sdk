import assert from 'node:assert/strict';
import test from 'node:test';
import { driverPayment, FIRST, END } from './testnet-buy-guard-fixture.mjs';

const paid = { requests: 1, guards: 1, signatures: 1, sends: 1, payments: 1 };

function assertPaid(p, record) {
  assert.deepEqual(p.counts(), paid, JSON.stringify(record.steps));
  const coords = p.w.coordinates.get(p.operationId);
  assert.equal(p.requests[0].guard, coords.payloadHash);
  assert.equal(p.requests[0].prepared.requestHash, coords.payloadHash);
  assert.equal(p.current().status, 'settled_verified');
  assert.equal(coords.reportedTxHash, p.signatures[0]);
  assert.equal(JSON.parse(p.sends[0].toString()).hash, coords.reportedTxHash);
}

test('normal driver handoff registers, signs, sends and settles one payment', async t => {
  const p = await driverPayment(t, 'normal');
  assertPaid(p, p.record);
});

test('a later order on the same wallet can actually pay after the first timed-out call is proven ended', async t => {
  const prior = await driverPayment(t, 'after-key', undefined, { rc35: true });
  await prior.restart();
  assert.equal(await prior.cancel(FIRST - 1), false);
  assert.equal(await prior.cancel(FIRST), false);
  assert.equal(await prior.cancel(END), true);
  await prior.restart();
  const next = await driverPayment(t, 'normal', prior, { rc35: true });
  assert.notEqual(next.operationId, prior.operationId);
  assert.equal(next.current().terms.buyer.wallet, prior.current().terms.buyer.wallet);
  assertPaid(next, next.record);
  assert.equal(prior.current().status, 'cancelled');
  assert.deepEqual(prior.counts(), { ...paid, sends: 0, payments: 0 });
});

test('after saving the signature only the wallet dispatches the retained bytes and the driver recovers by readback', async t => {
  const p = await driverPayment(t, 'after-copy');
  assert.deepEqual(p.counts(), { ...paid, sends: 0, payments: 0 });
  const signed = (await p.history()).filter(row => row.state === 'signed');
  assert.equal(signed.length, 1);
  const bytes = Buffer.from(signed[0].bytes, 'base64');
  assert.equal(JSON.parse(bytes.toString()).hash, p.signatures[0]);
  await p.restart();
  // No second wallet request. The wallet completes the saved effect, then the
  // restarted driver reads back the payment whose report was never delivered.
  await p.dispatch();
  assert.deepEqual(p.sends, [bytes]);
  const recovered = await p.run();
  assertPaid(p, recovered);
});
