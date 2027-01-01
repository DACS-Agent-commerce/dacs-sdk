// Restores the separate startup and already-open saved-network-mismatch cases
// from restart-steps.mjs:247 (commit 394ecd1b3) for a profile that binds the network.
// Ordinary restart callers without a startup scan remain in restart-steps.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import './test-loader.mjs';

const { checkBuyerStart } = await import('../../packages/dacs-client/src/dacs/buyer-start.mjs');
const { prepareCompletedPurchase, savedOperation, submitCompletedAgreement } = await import('./client-purchase.mjs');
const { CHANGED_VALUES, askedOf, copyFiles, editSaved, firstProgram, openProgram, requestOf, run } = await import('./restart-steps.mjs');

test('a saved network mismatch refuses startup and a post-startup network edit refuses the next step', async (t) => {
  const setup = await firstProgram(t);
  const purchase = await prepareCompletedPurchase(setup.world);
  await run(setup.world, purchase);
  await submitCompletedAgreement(setup.world, purchase);
  assert.equal(savedOperation(setup.world, purchase.operationId).status, 'awaiting_approval');
  await setup.world.close();
  const setupBroadcasts = setup.node.broadcasts.length;

  await t.test('startup refuses a saved network mismatch before opening', () => {
    const startupFiles = copyFiles(setup, 'startup-network');
    editSaved(startupFiles, purchase, CHANGED_VALUES.network.edit);
    const db = new DatabaseSync(startupFiles.paths.dbPath, { readOnly: true });
    try {
      assert.throws(() => checkBuyerStart(db, {}, setup.clock.now), { code: 'previous_purchase_open' });
    } finally {
      db.close();
    }
  });

  await t.test('already-open program refuses the next step when the saved network changes after startup', async (t) => {
    const openFiles = copyFiles(setup, 'open-network');
    const world = await openProgram(t, openFiles);
    const restore = editSaved(openFiles, purchase, CHANGED_VALUES.network.edit);
    try {
      await assert.rejects(
        () => world.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address }),
        { code: 'network_identity_mismatch' },
      );
      assert.equal(world.coordinates.get(purchase.operationId), null, 'no account number is reserved');
      assert.deepEqual(askedOf(world, { node: setup.node, setupBroadcasts }, purchase), { signatures: 0, routes: [], sends: 0, seller: [] });
    } finally {
      await world.close();
      restore?.();
    }
  });
});
