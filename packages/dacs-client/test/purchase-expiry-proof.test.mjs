import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DACS_SELLER_HTTP_PATHS as routes, DACS_SELLER_SESSION_PATHS as session } from '@kynesyslabs/dacs/wire';
import { closedReason, expiredChallengeHelp, moneyFacts } from '../src/dacs/purchase-display.mjs';
import { NO_PAYMENT_REQUEST } from '../src/dacs/unpaid-closing.mjs';

function saved(id) {
  const sessionNonce = 'a'.repeat(64);
  const protocol = {
    stage: 'bootstrap-failed', paymentRequest: NO_PAYMENT_REQUEST,
    bootstrapEnd: { kind: 'failed-bootstrap', code: 'context_challenge_expired', local: true },
    challenge: { expiresAt: 1234, sessionNonce }, identity: { bundle: { sessionNonce } },
    sessionBegin: { requestId: id, approvalSnapshot: { approved: null } },
    sellerRequests: { ['session:' + id]: { path: session.begin }, ['session:' + id + '-bootstrap']: { path: session.bootstrap } },
    attempts: [{ step: 'agreement-context', outcome: 'rejected', at: '2026-01-01T00:00:00.000Z' }],
  };
  return {
    operation: { id, status: 'agreement_rejected', terms: { protocol: { partyCheck: 'two-sided' } }, state: { protocol } },
    history: [{ seq: 1, type: 'created' }, { seq: 2, type: 'seller_request_recorded', data: { path: 'session:' + id } },
      { seq: 3, type: 'protocol_agreement-context', data: { outcome: 'rejected', stage: protocol.stage } }],
    held: false, final: false, receipts: {}, handoff: 'unknown', coords: null, nonceConsumption: null, approval: null,
  };
}

test('two-sided expiry refuses unknown markers and later requests or attempts on reloading saved records', t => {
  const dir = mkdtempSync(join(tmpdir(), 'expiry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'purchase.json');
  for (const patch of [
    { unexpected: null }, { recipeSnapshotHash: 'b'.repeat(64) }, { paymentEvidence: {} },
    { attempts: [{ step: 'payment', outcome: 'rejected' }] },
    { sellerRequests: { [routes.payments]: { path: routes.payments } } },
    { sellerRequests: { 'session:first': { path: session.identity } } },
  ]) {
    const row = saved('first');
    Object.assign(row.operation.state.protocol, patch);
    writeFileSync(file, JSON.stringify(row));
    for (const snapshot of [row, row, JSON.parse(readFileSync(file))]) {
      const { operation, history } = snapshot;
      assert.doesNotMatch(expiredChallengeHelp(operation), /Nothing was paid/, Object.keys(patch)[0]);
      assert.equal(closedReason(operation, history), null);
      assert.equal(moneyFacts(snapshot).money, 'unknown');
    }
  }
  const bad = saved('first');
  bad.history[1].data.path = routes.payments;
  assert.equal(closedReason(bad.operation, bad.history), null);
  assert.equal(moneyFacts(bad).money, 'unknown');
  assert.equal(moneyFacts(saved('next')).money, 'clear');
});
