import test from 'node:test';
import assert from 'node:assert/strict';
import { closedReason, moneyFacts } from '../src/dacs/purchase-display.mjs';
import { NO_PAYMENT_REQUEST } from '../src/dacs/unpaid-closing.mjs';

function expiry(id, partyCheck) {
  const sessionNonce = 'a'.repeat(64);
  const protocol = {
    stage: 'bootstrap-failed', paymentRequest: NO_PAYMENT_REQUEST,
    bootstrapEnd: { kind: 'failed-bootstrap', code: 'context_challenge_expired', local: true },
    challenge: { expiresAt: 1234, sessionNonce }, identity: { bundle: { sessionNonce } },
    sessionBegin: { approvalSnapshot: { approved: null } },
  };
  return {
    operation: { id, status: 'agreement_rejected', terms: { protocol: { partyCheck } }, state: { protocol } },
    history: [{ seq: 1, type: 'created' }, { seq: 2, type: 'protocol_agreement-context', data: { outcome: 'rejected', stage: protocol.stage } }],
    handoff: 'unknown', held: false, final: false, receipts: {}, coords: null, approval: null, nonceConsumption: null,
  };
}

test('ordinary local expiry requires complete history and uncontested payment records on every read', () => {
  const clean = expiry('first', 'single');
  const end = clean.history[1];
  const histories = [[end], [{ seq: 1, type: 'approved' }, end], [clean.history[0], { ...end, seq: 3 }],
    [clean.history[0], { seq: 2, type: 'broadcast_reported' }, { ...end, seq: 3 }], [...clean.history, { seq: 3, type: 'approved' }]];
  const conflicts = [
    { approval: {} }, { nonceConsumption: {} }, { approval: undefined }, { nonceConsumption: undefined },
    { receipts: { payment: {} } }, { coords: {} }, { handoff: 'none' }, { held: true }, { final: true },
    ...histories.map(history => ({ history })),
  ];
  for (const patch of conflicts) {
    const row = { ...clean, ...patch };
    for (const read of [row, row, JSON.parse(JSON.stringify(row))]) {
      assert.deepEqual(moneyFacts(read), { money: 'unknown', ownHash: null, closed: null }, JSON.stringify(patch));
      if (patch.history) assert.equal(closedReason(read.operation, read.history), null);
    }
  }
  for (const row of [clean, expiry('next', 'single')]) {
    assert.deepEqual(moneyFacts(row), { money: 'clear', ownHash: null, closed: "The seller's challenge expired." });
  }
});
