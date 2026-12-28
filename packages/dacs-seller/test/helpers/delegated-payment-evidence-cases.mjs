import assert from 'node:assert/strict';
import test from 'node:test';
import { assertReceipt, expiryWorld, ONE_OF_EACH, PAST_LEASE_MS, SESSION_MS } from './payment-expiry-world.mjs';

const waiting = { ...ONE_OF_EACH, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 };
const failure = code => Object.assign(new Error('TEST awaiting payment evidence'), { code });
const checkpoint = w => w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork;

async function beforeKey(t) {
  let calls = 0;
  const w = await expiryWorld(t, { nativeOptions: {
    onEvent(step) { if (step === 'workSaved' && ++calls === 1) throw failure('node_reply_invalid'); },
  } });
  await w.pay('first');
  const work = checkpoint(w);
  assert.deepEqual([work.anchorAttempts, work.evidenceSigning, work.anchorError.code], [1, true, 'node_reply_invalid']);
  assert.deepEqual(w.effects(), waiting);
  return { w, expected: ONE_OF_EACH, check: () => assert.equal(calls, 2) };
}

async function beforeApproval(t) {
  let asks = 0;
  const hold = { approval: { release: async () => {} } };
  const w = await expiryWorld(t, { nativeOptions: { walletApprovals: {
    approveAhead: async () => { if (++asks === 1) throw failure('approval_required'); return hold; },
    approveSendAhead: async () => hold,
  } } });
  await w.pay('first');
  await w.native.workWithout(w.s, 'evidenceSignRecord');
  const work = checkpoint(w);
  assert.deepEqual([work.anchorAttempts, work.evidenceSigning, work.evidenceSignRecord, work.anchorError.code], [1, undefined, undefined, 'approval_required']);
  assert.deepEqual(w.effects(), waiting);
  return { w, expected: ONE_OF_EACH, check: () => assert.equal(asks, 2) };
}

async function afterProof(t) {
  const w = await expiryWorld(t), { node } = w.native, { create, transactionState } = node;
  const signed = [];
  node.create = (...args) => {
    const tx = create(...args);
    signed.push(tx.hash);
    return tx;
  };
  w.native.faults.walletBroadcast = 1;
  await w.pay('first');
  assert.equal(signed.length, 1);
  assert.deepEqual(w.effects(), { ...waiting, evidenceSigned: 1, evidenceSent: 1 });
  assert.equal(checkpoint(w).anchorOutcome, 'unknown');
  assert.equal(transactionState(signed[0]), 'absent');
  let proofs = 0;
  node.transactionState = hash => {
    if (hash !== signed[0]) return transactionState(hash);
    proofs++;
    return { state: 'never-executed', numberUsedBy: null, sameLogicalAddress: false };
  };
  return { w, expected: { ...ONE_OF_EACH, evidenceSigned: 2, evidenceSent: 2 }, check() {
    assert.ok(proofs > 0);
    assert.deepEqual(signed.map(transactionState), ['absent', 'applied']);
    assert.equal(checkpoint(w).anchorAnswer.txHash, signed[1]);
  } };
}

for (const [step, setup] of [
  ['a node read before the key call', beforeKey],
  ['an approval wait on an earlier checkpoint', beforeApproval],
  ['proof that the saved CREATE is over', afterProof],
]) {
  for (const late of [false, true]) {
    test(`a ${late ? 'late report' : 'buyer command'} completes delivery after ${step}`, async t => {
      const { w, expected, check } = await setup(t);
      const before = w.effects(), original = checkpoint(w);
      await w.restart();
      w.advance(late ? SESSION_MS : PAST_LEASE_MS);
      assert.ok(await w.agent().openDeliveryProblem(w.s.jobId));
      await w.agent().newPaymentPass()();
      assert.deepEqual(w.effects(), before);
      assert.equal(checkpoint(w).anchorAttempts, 1);
      const answer = await w.pay('next');
      if (late) {
        assert.deepEqual([answer.status, answer.peerHeader, answer.derivedHeader, answer.json.result?.answer.delivery?.status],
          [200, null, null, 'delivered'], answer.text);
        assert.equal(w.rowOf('next'), undefined);
      } else await assertReceipt(w, answer);
      const work = checkpoint(w);
      assert.deepEqual([work.walletJournal, work.txHash, work.intake.evidenceHash], [original.walletJournal, w.s.txHash, original.intake.evidenceHash]);
      assert.ok(work.nativeReceipt);
      assert.deepEqual(w.effects(), expected);
      assert.equal(w.counts.evidenceSignatures, 2);
      w.agent().assertSettlementCredit(w.s.jobId);
      check();
    });
  }
}
