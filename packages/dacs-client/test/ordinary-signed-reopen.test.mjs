import assert from 'node:assert/strict';
import test from 'node:test';
import { paymentWorld } from './helpers/reopen-payment.mjs';

test('restart sends the ordinary signature once and keeps the neighbouring two-sided signature held', async t => {
  const { w, lane, seed, restart, refused } = await paymentWorld(t);
  const first = await seed(1, { ordinary: true, paired: false });
  const second = await seed(2, { paired: false });
  const status = async ({ record, tx }) => (await w.transport().reopenEligibility({
    operationId: record.operationId, lane, hash: tx.hash,
  })).status;
  const [signed] = await w.records(first.tx);
  assert.deepEqual((await w.records(first.tx)).map(r => r.state), ['signed']);
  assert.deepEqual((await w.records(second.tx)).map(r => r.state), ['signed']);
  await refused(second);
  await restart();
  assert.equal(await status(second), 'unavailable');
  await refused(second);
  await refused(second);

  assert.equal(await status(first), 'never-transmitted');
  assert.equal((await first.reopen()).result, 200);
  await assert.rejects(first.reopen(), { code: 'outcome_unknown' });
  await restart();
  await assert.rejects(first.reopen(), { code: 'outcome_unknown' });
  assert.equal(w.node.confirms, 1);
  assert.deepEqual(w.node.broadcasts, [first.tx.hash]);
  assert.equal(w.node.applied.size, 1);
  assert.equal(w.node.nonce, 1);
  assert.equal(JSON.stringify(w.node.applied.get(first.tx.hash)), Buffer.from(signed.bytes, 'base64').toString());
  assert.equal(await status(second), 'unavailable');

  // Recover the second payment's own matching records before retrying it.
  const row = { stage: 'broadcast-started', hash: second.tx.hash, nonce: 2, signedTransaction: second.tx,
    networkBinding: second.row.networkBinding };
  await w.plant(second.intent, row);
  await w.plant(lane, row);
  await restart();
  assert.equal((await second.reopen()).result, 200);
  await assert.rejects(second.reopen(), { code: 'outcome_unknown' });
  assert.deepEqual(w.node.broadcasts, [first.tx.hash, second.tx.hash]);
  assert.deepEqual(w.node.applied.get(second.tx.hash), second.tx);
});
