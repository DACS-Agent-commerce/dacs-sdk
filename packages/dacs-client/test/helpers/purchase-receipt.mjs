import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { COMMANDS, IN_PROGRESS, PAYMENTS, protocolOf } from './paid-access-world.mjs';
import { entriesOn } from './paid-receipt-steps.mjs';

// The late proof covers the profile through the hash of the original request, including its delegation.
export function acceptedReceipt(b, p, request) {
  const { stage, delivery, nativeEvidence, sessionDelegation, paymentEvidence, transfer, attempts } = protocolOf(b, p);
  assert.equal(stage, 'delivered', JSON.stringify(attempts.at(-1)));
  assert.deepEqual([b.stored(p.id).status, delivery.status, nativeEvidence.nativeReadback], ['settled_verified', 'delivered', 'present']);
  assert.equal(paymentEvidence.txHash, transfer.txHash);
  assert.deepEqual(sessionDelegation, JSON.parse(request).delegation);
  assert.deepEqual(b.stored(p.id).terms.protocol.wireProfile, sessionDelegation.payload.profile);
  assert.equal(entriesOn(b, p).length, 1);
  assert.equal(b.events(p.id).filter(({ type }) => type === 'protocol_delivery').length, 1);
  const reports = b.sent(COMMANDS).filter(({ body }) => JSON.parse(body).body.route === PAYMENTS);
  assert.ok(reports.length > 0 && reports.every(({ body }) => body.toString() === request));
  const proved = b.relayed(PAYMENTS).filter(({ host }) => host.headers['x-dacs-session-answer']);
  assert.ok(proved.length >= 1);
  const finals = proved.filter(({ host }) => JSON.parse(host.body).result.answer.delivery?.status === 'delivered');
  assert.equal(finals.length, 1);
  assert.equal(finals[0], proved.at(-1), 'the delivered answer is the last signed answer');
  for (const { host } of proved) {
    const { signature, ...entryProof } = JSON.parse(host.headers['x-dacs-session-answer']);
    assert.ok(signature);
    assert.deepEqual([entryProof.requestHash, entryProof.bodyHash], [sha256Hex(request), sha256Hex(host.body)]);
    const bodyAnswer = JSON.parse(host.body).result.answer;
    if (bodyAnswer.delivery?.status !== 'delivered') {
      assert.equal(bodyAnswer.delivery, undefined);
      assert.equal(bodyAnswer.status, 'held');
      assert.ok(['payment_evidence_pending', IN_PROGRESS.reason].includes(bodyAnswer.reason), bodyAnswer.reason);
    }
  }
  const { host } = finals[0];
  const { signature, ...proof } = JSON.parse(host.headers['x-dacs-session-answer']);
  assert.ok(signature);
  assert.deepEqual([proof.requestHash, proof.bodyHash], [sha256Hex(request), sha256Hex(host.body)]);
  assert.equal(JSON.parse(host.body).result.answer.delivery.status, 'delivered');
  b.restart();
  assert.deepEqual(protocolOf(b, p).delivery, delivery);
  assert.deepEqual(protocolOf(b, p).paymentEvidence, paymentEvidence);
  return 'dacs-session-answer:v1:' + canonicalize(proof);
}
