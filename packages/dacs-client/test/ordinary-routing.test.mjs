import test from 'node:test';
import assert from 'node:assert/strict';
import { ageLimits, BASE_REQUIREMENT, contentHash, readAgeSetting, requirementHash } from '@kynesyslabs/dacs';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { expireElapsed } = await import('../src/host/purchase-ops.mjs');

test('only a saved two-sided purchase can recover by account without sending a claim', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const purchase = await w.handOff('TEST-account');
  const tx = w.signedTransfer(purchase);
  await w.sendRecorded(purchase, tx);
  const owner = { accountId: w.accountId, operationId: purchase.operationId };
  // Restore a two-sided order from disk with the switch off in the new service.
  const { terms } = w.ops.get(owner.accountId, owner.operationId);
  terms.protocol.partyCheck = 'two-sided';
  w.db.prepare('UPDATE operations SET terms=?,terms_hash=? WHERE id=?').run(JSON.stringify(terms), contentHash(terms), owner.operationId);
  await w.restart();
  w.node.set(purchase, tx);
  const recheck = t.mock.fn(async row => row);
  const service = w.serviceWith({ ...w.protocol, recheck }, { withStop: false, purchaseChecks: { finalResultFrom: 'not-active' } });
  for (let attempt = 0; attempt < 2; attempt++) {
    const { operation, verification } = await service.protocolRecheck(owner);
    assert.equal(operation.terms.protocol.partyCheck, 'two-sided');
    assert.equal(operation.status, 'settled_verified');
    assert.equal(verification.txHash, tx.hash);
    assert.equal(recheck.mock.callCount(), 0);
  }
});

test('damaged vet terms cannot expire as ordinary and a two-sided hold needs fresh proof to end', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const { operationId } = await w.seedCommitted('TEST-unpaid', { twoSided: true, seedOrder(terms) {
    Object.assign(terms.protocol, { requirement: BASE_REQUIREMENT, requirementHash: requirementHash(BASE_REQUIREMENT),
      credentialLimits: ageLimits(readAgeSetting().value) });
  } });
  const read = () => w.ops.get(w.accountId, operationId);
  const now = () => Date.parse(read().expiresAt) + 1;
  const expire = proof => expireElapsed(w.ops, read(), now, proof);
  const original = JSON.stringify(read().terms);
  const write = terms => w.db.prepare('UPDATE operations SET terms=? WHERE id=?').run(terms, operationId);
  assert.equal(expire(() => false).status, 'awaiting_approval');
  await w.restart();
  const damaged = read().terms;
  damaged.protocol.partyCheck = null;
  write(JSON.stringify(damaged));
  assert.throws(() => expire(() => true), { code: 'unresolved_payment' });
  assert.equal(read().status, 'awaiting_approval');
  write(original);
  assert.equal(expire(() => true).status, 'expired');
  assert.equal(read().status, 'expired');
});
