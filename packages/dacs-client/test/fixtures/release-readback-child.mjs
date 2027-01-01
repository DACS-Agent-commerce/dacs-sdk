import assert from 'node:assert/strict';
import '../helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from '../helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { readbackService } = await import('../helpers/saved-two-sided-handoff.mjs');
const { retainedLaneWorld } = await import('../helpers/retained-native-lane-world-two-sided.mjs');
const [directory, address, operationId, hash, cut, previous] = process.argv.slice(2);
const w = await retainedLaneWorld({ after() {} }, standIns, { fileBacked: true, existing: { directory, wallet: { address } } });
if (w.operation({ operationId }).terms.protocol.partyCheck === 'two-sided') w.service = readbackService(w);
const { signedTransaction } = await w.durable.get('devnet/native-transfer/' + hash);
w.native.transaction = { ...signedTransaction, status: 'confirmed', blockNumber: 7 };
w.native.statusAnswer = { state: 'included', blockNumber: 7 };
w.native.block.content.ordered_transactions = [hash];
function stop() {
  assert.equal(w.sends(), 0);
  process.kill(process.pid, 'SIGKILL');
}
if (cut === 'pending') {
  w.node.answer(previous, { observation: { status: 'pending', txHash: previous } });
  const report = await w.reportPortal({ operationId, token: w.ops.handoffTokenFor(operationId) }, previous);
  assert.equal(report.verification.outcome, 'awaiting_inclusion');
  stop();
}
if (cut === 'report') {
  const { from: payer, target: payee, amountOs } = w.coordinates.get(operationId);
  w.node.answer(previous, {
    observation: { status: 'included', sourceDisposition: 'included', txHash: previous, payer, payee, amountOs, blockNumber: 7 },
    body: { ...w.native.transaction, hash: previous },
  });
  const report = await w.reportPortal({ operationId, token: w.ops.handoffTokenFor(operationId) }, previous);
  assert.equal(report.verification.outcome, 'transaction_unconfirmed');
  stop();
}
const put = w.native.journal.put;
w.native.journal.put = async (key, value) => {
  await put(key, value);
  if (value.stage === 'observed' && key.startsWith(cut === 'intent' ? 'devnet/native-transfer/' : 'devnet/native-wallet/') && cut !== 'settlement') stop();
};
const exec = w.db.exec.bind(w.db);
w.db.exec = (sql) => {
  if (cut === 'before-commit' && /^COMMIT/i.test(sql) && w.coordinates.get(operationId).verifiedAt) stop();
  const result = exec(sql);
  if (cut === 'after-commit' && /^COMMIT/i.test(sql) && w.coordinates.get(operationId).verifiedAt) stop();
  if (cut === 'settlement' && /^COMMIT/i.test(sql) && w.coordinates.get(operationId).verifiedAt) stop();
  return result;
};
if (cut === 'unavailable') w.chain.observePurchaseTransfer = async () => { throw new Error('TEST read unavailable'); };
const result = previous && !w.coordinates.get(operationId).verifiedAt ? await w.reportPortal({ operationId, token: w.ops.handoffTokenFor(operationId) }, hash)
  : await w.service.verifyDeal({ accountId: w.accountId, operationId });
if (cut === 'unavailable' || cut === 'resolved') {
  assert.equal(result.verification.nativeNonceResolved, cut === 'resolved');
  stop();
}
assert.fail('readback ended at ' + result.verification.outcome);
