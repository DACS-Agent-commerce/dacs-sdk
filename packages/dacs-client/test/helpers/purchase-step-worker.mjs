// A second buyer process over the files of another file-backed lane world. It takes one step of a purchase and ends itself with SIGKILL, closing
// nothing: after `approve` or `guard` is saved, or inside `cancel` once the used number is saved and before anything is decided about it.
import assert from 'node:assert/strict';
import './wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./retained-native-lane-world-two-sided.mjs');
const { step, directory, address, payee, operationId, key, chainNonce, clock, answer, relay, landed, provenOver } = JSON.parse(process.argv[2]);
let reads = 0;
// `provenOver` is the purchase's own signed payment, which the source has proven can never run.
const over = (source) => ({ binding: async (request) => (request.phase === 'readback' && request.hash === provenOver ? { disposition: 'failed', hash: provenOver, resolved: true, neverExecuted: true } : source.binding(request)) });
const w = await retainedLaneWorld({ after() {} }, standIns, {
  existing: { directory, wallet: { address } }, seller: { address: payee }, fileBacked: true,
  ...(provenOver && { ownRpc: false, sourceMembers: over }),
  ...(relay && { signedLane: () => ++reads === 2 && step === 'taken' ? 'signed' : 'unsigned', closePayment: () => assert.fail() }),
});
const { terms, state: { protocol: { agreement, commitment } } } = w.ops.get(w.accountId, operationId), token = w.ops.handoffTokenFor(operationId);
standIns.agreements.set(agreement.anchorReceipt.logicalAddress, agreement.anchorReceipt);
standIns.commitments.set(terms.protocol.jobId, commitment);
Object.assign(w, { chainNonce, clock });
// `landed` is the signed write that the parent's node has confirmed. This process reads the same node answers.
if (landed) {
  const { createNode } = await import('./overtaken-purchase-world-two-sided.mjs'), node = createNode(() => landed.signature.data);
  node.lands(landed.hash, landed.content);
  node.nonce = chainNonce;
  w.readNode = (message, data) => node.fetch(null, { body: JSON.stringify({ params: [{ message, data }] }) });
}
if (step === 'defer' || step === 'close' || step === 'held' || step === 'taken') {
  const result = await w.service.cancel({ accountId: w.accountId, operationId });
  assert.equal(result.cancelled, step === 'close');
  if (relay) assert.equal(reads, step === 'defer' ? 1 : 2);
  if (step === 'held') assert.match(result.message, /The payment remains unresolved\. Do not pay again\.$/);
  if (step === 'defer') assert.match(result.message, /call cancel_wallet_handoff again/);
} else if (step === 'reader') {
  const service = w.serviceWith({ ...w.protocol }, { withStop: false });
  await assert.rejects(service.approve({ operationId, token, ...answer }), { code: 'approval_scope_changed' });
} else if (step === 'stop') {
  w.chain.getTransactionFees = async () => { w.stop = true; return 1n; };
  await assert.rejects(w.protocol.readNativePaymentLane(w.operation({ operationId }), key, () => 1), { code: 'writes_stopped' });
} else if (step === 'begin') {
  w.chain.getTransactionFees = async () => {
    w.db.prepare("UPDATE operations SET state = json_remove(state, '$.protocol.sellerRequests') WHERE id = ?").run(operationId);
    return 1n;
  };
  await assert.rejects(w.protocol.readNativePaymentLane(w.operation({ operationId }), key, () => 1),
    { code: 'approval_scope_changed', message: /already handed out/ });
} else if (step === 'expiry') {
  const { verify } = w.verifier;
  w.verifier.verify = async query => {
    const listing = await verify(query);
    w.clock = Date.parse(w.operation({ operationId }).expiresAt);
    return listing;
  };
  await assert.rejects(w.service.issueApprovalChallenge({ operationId, token, address }), { code: 'invalid_state' });
} else if (step === 'listing') {
  const { verify } = w.verifier;
  w.chain.getAddressNonce = async () => {
    w.verifier.verify = async query => {
      assert.equal(query.fresh, true);
      return { ...await verify(query), transactable: false, chainAnswered: true, disposition: 'revoked' };
    };
    return chainNonce;
  };
  const { operation, payload } = await w.service.approve({ operationId, token, ...answer });
  assert.deepEqual([operation.status, payload], ['terms_changed', null]);
} else if (step === 'approve') {
  const { operation, refused } = await w.service.approve({ operationId, token, ...answer });
  if (operation.status !== 'payment_handoff') throw new Error(`TEST not handed out: ${refused ?? operation.status}`);
} else if (step === 'guard') await w.service.nativePaymentLane({ operationId, token, key });
else {
  let hold = w.holdEntries();
  const ended = w.service.cancel({ accountId: w.accountId, operationId }).then(() => { throw new Error('TEST the cancel ended before its stop'); });
  for (;;) {
    await Promise.race([hold.reached, ended]);
    if (w.ops.history(operationId).some(event => event.type === 'payment_nonce_used')) break;
    hold.release();
    hold = w.holdEntries();
  }
}
process.kill(process.pid, 'SIGKILL');
