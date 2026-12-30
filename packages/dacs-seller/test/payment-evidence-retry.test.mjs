import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import './helpers/payment-evidence-reopen-cases.mjs';
import { adapterWorld, assertNothingSent, evidenceInput } from '../../dacs-client/test/helpers/payment-evidence-adapter-world.mjs';
import { heldNativeEvidence } from '../src/dacs/payment-evidence-refusal.mjs';
import { paymentEvidenceProblem, saveAnchorError } from '../src/dacs/payment-evidence-retry.mjs';
import { operatorClosingError } from '../src/devnet-demo/operator-approval.mjs';
import { expiryWorld, ONE_OF_EACH, PAST_LEASE_MS } from './helpers/payment-expiry-world.mjs';

test('transient stop, lease and node-read codes at the payment evidence step remain retryable', () => {
  for (const code of ['payment_readback_required', 'os_denomination_required', 'seller_stopped', 'peer_reconciliation_conflict']) {
    assert.equal(paymentEvidenceProblem({ code }), null, code);
  }
});

test('the saved refusal keeps what the approval waits for, and the buyer is answered without it', () => {
  const refused = (code, reason) => Object.assign(new Error(code, { cause: Object.assign(new Error('TEST refusal'), { code: 'approval_refused', reason }) }), { code });
  const answer = (work) => heldNativeEvidence({ ...work, intake: {} }, { disposition: 'indeterminate' });
  const shown = { code: 'approval_required', message: 'approval_required' }, final = { code: 'user_rejected', message: 'user_rejected' };
  const work = { evidence: { jobId: 'TEST-job' } };
  saveAnchorError(work, refused('approval_required', 'operator-fee-budget'));
  assert.deepEqual(work.anchorError, { ...shown, approvalWait: 'operator-fee-budget' });
  assert.deepEqual(answer(work).anchorError, shown);
  const declined = { evidence: work.evidence, anchorError: final };
  saveAnchorError(declined, refused('approval_required', 'write-fee-cap'));
  assert.deepEqual([declined.anchorError, declined.anchorRetryError], [final, { ...shown, approvalWait: 'write-fee-cap' }]);
  assert.deepEqual([answer(declined).anchorError, answer(declined).anchorRefusal], [shown, final]);
  for (const error of [refused('user_rejected', 'purchase-closed'), refused('approval_required', 'TEST reason\n'), Object.assign(new Error('approval_required'), { code: 'approval_required' })]) {
    const other = { evidence: work.evidence };
    saveAnchorError(other, error);
    assert.deepEqual(other.anchorError, { code: error.code, message: error.message });
  }
});

test('only a recognized temporary approval reason describes a wait', () => {
  const work = {};
  const cause = Object.assign(new Error('TEST wait'), { code: 'approval_refused', reason: 'different-limit' });
  saveAnchorError(work, Object.assign(new Error('TEST approval required', { cause }), { code: 'approval_required' }));
  assert.equal(Object.hasOwn(work.anchorError, 'approvalWait'), false);
});

function approvalBeforeSigning(approve) {
  const hold = { approval: { release: async () => {} } };
  return { walletApprovals: {
    approveAhead: async () => { await approve(); return hold; },
    approveSendAhead: async () => hold,
  } };
}

for (const restart of [false, true]) test(`a live buyer keeps the approval retry when the sweep reaches the job with a stale review${restart ? ' after restart' : ''}`, async t => {
  let asks = 0, finished = false, approve = false;
  const w = await expiryWorld(t, {
    nativeOptions: approvalBeforeSigning(() => {
      asks++;
      if (!approve) throw operatorClosingError('approval_ask_expired');
    }),
    onAgent(agent) {
      const recover = agent.reconcileTransport;
      agent.reconcileTransport = async input => {
        try { return await recover(input); }
        finally { if (input.ownRun) finished = true; }
      };
    },
  });
  await w.pay('first');
  if (restart) {
    await w.restart();
    // The host starts its own payment pass as it returns. While that one runs, a sweep starts none.
    const startup = w.agent().initialPaymentPass;
    assert.equal(typeof startup?.then, 'function');
    await startup;
  }
  w.advance(PAST_LEASE_MS);
  assert.equal(await w.agent().openDeliveryProblem(w.s.jobId), 'the buyer can still request payment approval');
  // Model a sweep whose first read preceded the unanswered request.
  t.mock.method(w.agent(), 'openDeliveryProblem', async () => null, { times: 1 });
  await w.sweep();
  const end = Date.now() + 60_000;
  while (!finished && Date.now() < end) await pause(50);
  assert.equal(finished, true);
  assert.deepEqual([asks, w.effects().evidenceSigned, w.effects().evidenceSent], [1, 0, 0]);
  approve = true;
  await w.pay('retry');
  assert.equal(asks, 2);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  assert.equal(w.native.counts.resends, 0);
});

test('a paid order finishes once when the operator fee budget has room', async (t) => {
  const wallet = await adapterWorld(t), input = evidenceInput(wallet);
  let asks = 0;
  const w = await expiryWorld(t, { nativeOptions: approvalBeforeSigning(() => {
    if (++asks > 1) return;
    wallet.approval.script.push(() => {
      throw Object.assign(new Error('TEST budget'), { code: 'approval_refused', reason: 'operator-fee-budget' });
    });
    return wallet.adapter.approveAhead(input);
  }) });
  await w.pay('first');
  assert.equal(w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork.anchorError.code, 'approval_required');
  assert.equal(w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork.anchorError.approvalWait, 'operator-fee-budget');
  assertNothingSent(wallet);
  assert.equal(wallet.innerSigns.length, 0);
  assert.equal(w.effects().evidenceSigned, 0);
  w.advance(3_600_001);
  assert.equal(await w.agent().openDeliveryProblem(w.s.jobId), null);
  const end = Date.now() + 180_000;
  do {
    await w.sweep();
    await pause(100);
  } while (!w.effects().deliveryEvidence && Date.now() < end);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  assert.equal(asks, 2);
  assert.equal(w.native.counts.resends, 0);
});

for (const code of ['approval_mismatch', 'node_window_unknown', 'wallet_journal_conflict',
  'signer_reservation_uncertain', 'user_rejected', 'future_refusal']) {
  test(`an open payment shows ${code} for review before another wallet attempt`, async (t) => {
    const w = await expiryWorld(t, { nativeOptions: approvalBeforeSigning(() => {
      throw Object.assign(new Error('TEST held'), { code });
    }) });
    await w.pay('first');
    w.advance(PAST_LEASE_MS);
    assert.match(await w.agent().openDeliveryProblem(w.s.jobId), new RegExp(code));
    assert.equal(w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork.anchorAttempts, 1);
    assert.equal(w.effects().evidenceSigned, 0);
    assert.equal(w.effects().evidenceSent, 0);
  });
}

test('a paid order reports each approval limit once across buyer commands and a restart', async (t) => {
  const lines = [], { write } = fs;
  t.mock.method(fs, 'write', (fd, line, ...rest) => {
    if (fd === 2 && String(line).startsWith('seller-payment:')) lines.push(String(line));
    return write.call(fs, fd, line, ...rest);
  });
  let reason = 'operator-fee-budget';
  const w = await expiryWorld(t, { nativeOptions: approvalBeforeSigning(() => {
    const cause = Object.assign(new Error('TEST wait'), { code: 'approval_refused', reason });
    throw Object.assign(new Error('TEST approval required', { cause }), { code: 'approval_required' });
  }) });
  await w.pay('first');
  reason = 'hourly-write-limit';
  await w.pay('second');
  await w.restart();
  reason = 'operator-fee-budget';
  await w.pay('third');
  await pause(100);
  const notices = lines.filter((line) => line.includes(w.s.jobId));
  assert.equal(notices.length, 2);
  assert.match(notices[0], /operator-fee-budget/);
  assert.match(notices[1], /hourly-write-limit/);
  assert.equal(w.effects().evidenceSigned, 0);
  assert.equal(w.effects().evidenceSent, 0);
});

test('a paid order reports each known review once and shares one notice for other wallet codes', async t => {
  const lines = [], { write } = fs;
  t.mock.method(fs, 'write', (fd, line, ...rest) => {
    if (fd === 2 && String(line).startsWith('seller-payment:')) lines.push(String(line));
    return write.call(fs, fd, line, ...rest);
  });
  let code;
  const w = await expiryWorld(t, { nativeOptions: approvalBeforeSigning(() => {
    throw Object.assign(new Error('TEST awaiting review'), { code });
  }) });
  const known = ['payment_evidence_person_required', 'wallet_journal_changed', 'wallet_journal_conflict',
    'signer_reservation_uncertain', 'approval_mismatch', 'user_rejected'];
  let attempt = 0;
  async function ask(next) {
    code = next;
    const answer = await w.pay(`review-${++attempt}`);
    assert.equal(answer.json.result.answer.anchorError.code, next, answer.text);
  }
  await ask('outcome_unknown');
  await ask('other_wallet_1');
  await w.restart();
  for (const reason of known) await ask(reason);
  await w.restart();
  for (const reason of ['outcome_unknown', 'payment_evidence_person_required', 'user_rejected', 'other_wallet_2', 'wallet_journal_custom']) await ask(reason);
  await pause(100);
  const notices = lines.filter(line => line.includes(w.s.jobId) && line.includes('review the payment evidence'));
  assert.deepEqual(notices.map(line => line.split(w.s.jobId + ' ')[1].split(':')[0]), ['outcome_unknown', 'other_wallet_1', ...known]);
  assert.deepEqual([w.effects().evidenceSigned, w.effects().evidenceSent], [0, 0]);
});

test('a saved operator refusal needs one check and no approval after the session ends', async (t) => {
  let approvals = 0, checks = 0;
  const w = await expiryWorld(t, { onAgent: (agent) => {
    for (const name of ['openDeliveryProblem', 'openPaymentProblem']) {
      const check = agent[name];
      agent[name] = (...args) => { checks++; return check(...args); };
    }
  }, nativeOptions: approvalBeforeSigning(() => {
    approvals++;
    throw Object.assign(new Error('TEST approval declined'), { code: 'user_rejected' });
  }) });
  await w.pay('first');
  w.advance(3_600_001);
  const before = w.effects(), prior = w.agent().durableSessionOf(w.s.jobId);
  checks = 0;
  await w.agent().newPaymentPass()();
  assert.equal(checks, 1);
  assert.equal(approvals, 1);
  assert.equal(before.evidenceSigned, 0);
  assert.equal(before.evidenceSent, 0);
  assert.deepEqual(w.effects(), before);
  assert.deepEqual(w.agent().durableSessionOf(w.s.jobId), prior);
});

test('a payment refused before evidence intake remains rejected', async t => {
  const { nativePaymentWorld } = await import('./helpers/native-payment-wire-fixture.mjs');
  const w = await nativePaymentWorld(t), p = await w.purchase();
  const txHash = w.node.pay({ from: w.buyerKey.address, to: p.payout.payeeAddress, amountOs: '1' });
  const answer = await p.claim(txHash);
  assert.deepEqual([answer.status, answer.reason], ['rejected', 'payment-amount-mismatch']);
  assert.equal(w.counts.walletSignatures, 0);
  assert.equal(w.createsAt('dacs4:deliverable:' + p.jobId), 0);
});
