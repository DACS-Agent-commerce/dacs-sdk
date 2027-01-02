import assert from 'node:assert/strict';
import test from 'node:test';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { BOUND_PIN_VERSION, NOW, openPaymentRelay, sendPayment, signPayment } from './helpers/native-payment-relay.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');

test('an unreadable held signature leaves the reported payment lane and intent unchanged', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  w.native.context.connectionId = 'TEST-unreadable-held';
  const p = await w.issue('TEST-unreadable-held', { createNonce: 1, deadline: NOW + 1_800_000 });
  const held = await signPayment(w, p, { change: { reference_block: 99 } });
  const sent = await signPayment(w, p, { change: { reference_block: 100 } });
  await w.recordPasses(held.tx, [['p1', 'signed'], ['p1', 'signed-held']], { operationId: 'TEST-held' });
  const relay = openPaymentRelay(w.durable, {
    nonce: () => 1,
    broadcastReply: () => Response.json({ result: 200, response: null, require_reply: false, extra: null }),
  });
  try { await sendPayment(relay, sent); } finally { await relay.transport.close(); }

  const lane = nativeWalletLaneKey(w.native.source.pins, sent.address);
  const intent = hash => w.durable.get(`devnet/native-transfer/${hash}`);
  const pair = () => Promise.all([w.durable.get(lane), intent(sent.hash)]);
  const before = await pair();
  for (const row of before) assert.deepEqual([row.hash, row.stage, row.closing], [sent.hash, 'broadcast-answered', undefined]);
  assert.equal(await intent(held.hash), undefined);

  const chain = createReferenceBlockNode({ reviewed: true, address: sent.address, signHex: w.wallet.signHex, notFoundMode: '404' });
  chain.number = 1;
  chain.later(11);
  let unreadable = true, attempted = false;
  w.readNode = async (message, data) => {
    if (unreadable && data?.hash === held.hash) {
      attempted = true;
      throw new Error('TEST held status unavailable');
    }
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return;
    const answer = await chain.handle({ method: 'nodeCall', params: [{ message, data }] });
    if (message === 'getBlockByNumber' && answer.response) answer.response.content.timestamp = NOW / 1000 + data.blockNumber;
    return Response.json(answer);
  };
  const verify = async () => (await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, txHash: sent.hash })).verification.outcome;
  assert.equal(await verify(), 'awaiting_inclusion');
  assert.equal(attempted, true);
  assert.equal(await intent(held.hash), undefined);
  assert.deepEqual(await pair(), before);

  unreadable = false;
  chain.later(1);
  assert.equal(await verify(), 'awaiting_inclusion');
  const first = await intent(held.hash);
  assert.deepEqual([first.failure, first.closing.block.number], [{ unsent: true }, chain.head]);
  assert.deepEqual(await pair(), before);
  chain.later(16);
  assert.equal(await verify(), 'awaiting_inclusion');
  assert.equal((await intent(held.hash)).failure.nonceFence, 1);
  assert.deepEqual((await pair()).map(row => row.closing.block.number), [chain.head, chain.head]);
  chain.later(15);
  assert.equal(await verify(), 'awaiting_inclusion');
  chain.later(1);
  assert.equal(await verify(), 'never_executed');
  for (const row of await pair()) assert.deepEqual([row.stage, row.failure.nonceFence], ['failed', 1]);
});
