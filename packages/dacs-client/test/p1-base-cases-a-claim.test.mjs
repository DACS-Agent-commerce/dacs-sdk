import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash } from '@kynesyslabs/dacs';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');

test('P1.3 Account-only recovery verifies the journal payment without starting a seller claim', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const purchase = await w.handOff('TEST-account-recheck');
  const tx = w.signedTransfer(purchase);
  await w.sendRecorded(purchase, tx);
  const { terms } = w.ops.get(w.accountId, purchase.operationId);
  terms.protocol.partyCheck = 'two-sided';
  w.db.prepare('UPDATE operations SET terms=?,terms_hash=? WHERE id=?').run(JSON.stringify(terms), contentHash(terms), purchase.operationId);
  await w.restart();
  w.node.set(purchase, tx);
  const recheck = t.mock.fn(async operation => operation);
  const service = w.serviceWith({ ...w.protocol, recheck }, { withStop: false, purchaseChecks: { finalResultFrom: 'not-active' } });

  const result = await service.protocolRecheck({ accountId: w.accountId, operationId: purchase.operationId });
  assert.equal(result.verification.outcome, 'verified');
  assert.equal(result.verification.txHash, tx.hash);
  assert.equal(result.operation.status, 'settled_verified');
  assert.equal(recheck.mock.callCount(), 0, 'the disabled claim gate must stop seller continuation');
});
