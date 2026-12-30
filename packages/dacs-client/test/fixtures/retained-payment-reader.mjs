// A second client reads the same handoff from the existing purchase and wallet stores.
import { BOUND_PIN_VERSION } from '../helpers/native-payment-relay.mjs';
import assert from 'node:assert/strict';
import { nodeInclusionAnswer, nodeTransactionAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';
import '../helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from '../helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('../helpers/retained-native-lane-world.mjs');
const { directory, address, operationId, hashes } = JSON.parse(process.argv[2]);
const end = [];
const w = await retainedLaneWorld({ after: close => end.push(close) }, standIns, {
  fileBacked: true, pinVersion: BOUND_PIN_VERSION, existing: { directory, wallet: { address } },
});
try {
  const transactions = new Map();
  for (const hash of hashes) {
    const row = await w.durable.get(`devnet/native-transfer/${hash}`);
    transactions.set(hash, nodeTransactionAnswer(row.signedTransaction, { blockNumber: 7 }));
  }
  assert.equal(transactions.size, 2);
  w.native.block.content.ordered_transactions = hashes;
  w.readNode = (message, { hash } = {}) => {
    const tx = transactions.get(hash);
    if (message === 'getTransactionStatus') return Response.json({ result: 200, response: nodeInclusionAnswer(tx) });
    if (message === 'getTxByHash') return Response.json({ result: 200, response: tx });
  };
  const request = { operationId, token: w.ops.handoffTokenFor(operationId) };
  await assert.rejects(w.recheck(request), error => {
    assert.equal(error.code, 'payment_recovery_uncertain');
    assert.match(error.message, /more than one transfer matches the handoff/);
    assert.match(error.message, /do not pay again/i);
    for (const hash of hashes) assert.ok(error.message.includes(hash));
    return true;
  });
  const result = await w.service.prepareHandoff(request);
  assert.deepEqual([result.refused, result.payload, w.sends()], ['native_payment_already_issued', null, 0]);
  assert.equal(w.coordinates.get(operationId).verifiedAt, null);
} finally {
  for (const close of end.reverse()) await close();
}
