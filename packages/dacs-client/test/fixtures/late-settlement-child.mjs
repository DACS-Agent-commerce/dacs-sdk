import assert from 'node:assert/strict';
import '../helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from '../helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('../helpers/retained-native-lane-world-two-sided.mjs');
const { intentFor, laneFor } = await import('../helpers/unpaid-world.mjs');
const { at, directory, operationId, hash, address } = JSON.parse(process.argv[2]);
const wallet = { address, signHex(value) {
  assert.equal(value, hash);
  return row.signedTransaction.signature.data;
} };
const w = await retainedLaneWorld({ after() {} }, standIns, { existing: { directory, wallet }, fileBacked: true });
const { readbackService } = await import('../helpers/saved-two-sided-handoff.mjs');
w.service = readbackService(w);
const intent = intentFor({ hash }), row = await w.durable.get(intent), lane = laneFor(row);
w.chainNonce = row.nonce;
w.node.set({ operationId }, { hash, content: row.signedTransaction.content });
function stop(step) {
  if (step === at && w.sends() === 0) process.kill(process.pid, 'SIGKILL');
}
const { put } = w.native.journal;
w.native.journal.put = async (key, value) => {
  await put(key, value);
  if (key === intent) stop('intent');
  if (key === lane) stop('lane');
};
w.ops.onTransition(operation => stop(operation.status));
await w.service.verifyDeal({ accountId: w.accountId, operationId, txHash: w.coordinates.get(operationId).reportedTxHash ? undefined : hash });
assert.fail('expected a durable settlement write');
