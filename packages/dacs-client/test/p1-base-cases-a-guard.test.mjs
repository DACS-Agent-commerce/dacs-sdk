import assert from 'node:assert/strict';
import test from 'node:test';
import './helpers/wire-client-fixture.mjs';
import { contentHash } from '@kynesyslabs/dacs';
import { seedApproval } from './helpers/approval-reader.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');

test('P1.1 The one-time wallet guard waits for fresh delegated approval after the fee read', async t => {
  const w = await retainedLaneWorld(t, standIns);
  const p = await w.handOff('TEST-delegated-guard');
  const operation = w.operation(p);
  const requestId = 'TEST-begin', expiresAt = Date.parse(operation.expiresAt);
  Object.assign(operation.terms.protocol, { partyCheck: 'two-sided', sellerTransport: { delegation: {} } });
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?')
    .run(JSON.stringify(operation.terms), contentHash(operation.terms), operation.id);
  Object.assign(operation.state.protocol, {
    sessionBegin: { requestId, scope: { buyer: w.wallet.address, expiresAt } },
    sessionDelegation: { payload: { expiresAt } },
    sellerRequests: { [sessionRequestKey(requestId)]: {} },
  });
  seedApproval(w.db, operation, w.binding);

  // The initial check sees the approved binding. Only a fresh read can see the change.
  const fee = w.chain.getTransactionFees;
  w.chain.getTransactionFees = async () => {
    const result = await fee();
    w.db.prepare("UPDATE operations SET state = json_remove(state, '$.protocol.sessionBegin.approvalSnapshot.bindingDigest') WHERE id = ?")
      .run(operation.id);
    return result;
  };
  const outcome = await w.protocol.readNativePaymentLane(w.operation(p), p.key, () => 30_000)
    .then(() => 'guard returned', error => error.code);
  const issued = w.operation(p).state.protocol.nativePaymentLaneIssued;
  const events = w.history(p).filter(event => event.type === 'protocol_native_wallet_guard_issued');
  assert.deepEqual([outcome, issued, events.length], ['approval_scope_changed', undefined, 0]);
});
