// Restores the live-to-expired transfer-claim hold sequence from profile-program.mjs
// on a two-sided unpaid order (ordinary Phase 0 orders allow cancel regardless of an
// unrelated wallet transfer claim; that case remains in profile-program.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { contentHash } from '@kynesyslabs/dacs';
import './test-loader.mjs';

const { transferClaimsKey } = await import('../../packages/dacs-client/src/wallet/devnet-native-transport.mjs');
const { NO_PAYMENT_REQUEST } = await import('../../packages/dacs-client/src/dacs/unpaid-closing.mjs');
const { prepareCompletedPurchase, savedOperation, submitCompletedAgreement } = await import('./client-purchase.mjs');
const { askedOf, firstProgram, openProgram, run, writesOf } = await import('./restart-steps.mjs');

function markTwoSided(dbPath, operationId) {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare('SELECT terms, state FROM operations WHERE id = ?').get(operationId);
    const terms = JSON.parse(row.terms);
    terms.protocol.partyCheck = 'two-sided';
    const state = JSON.parse(row.state);
    state.protocol.paymentRequest ??= NO_PAYMENT_REQUEST;
    db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ? WHERE id = ?')
      .run(JSON.stringify(terms), contentHash(terms), JSON.stringify(state), operationId);
  } finally {
    db.close();
  }
}

test('a live transfer claim holds a two-sided unpaid order until the claim expires', async (t) => {
  const setup = await firstProgram(t);
  let time = setup.clock.now();
  setup.clock.now = () => time;
  const purchase = await prepareCompletedPurchase(setup.world);
  await run(setup.world, purchase);
  await submitCompletedAgreement(setup.world, purchase);
  assert.equal(savedOperation(setup.world, purchase.operationId).status, 'awaiting_approval');
  await setup.world.close();
  const setupBroadcasts = setup.node.broadcasts.length;

  markTwoSided(setup.paths.dbPath, purchase.operationId);

  const world = await openProgram(t, setup, { now: () => time });
  const { accountId, operationId } = purchase;
  const state = () => {
    const op = savedOperation(world, operationId);
    return [op.status, op.state];
  };
  const initial = state();
  const { terms } = savedOperation(world, operationId);
  const cancel = () => world.service.cancel({ accountId, operationId });
  const next = () => prepareCompletedPurchase(world, 'TEST-next');

  await world.journal.put(
    transferClaimsKey(terms.domain, terms.buyer.wallet),
    { claims: [{ expiresAt: new Date(time + 60_000).toISOString() }] },
  );
  for (let i = 0; i < 2; i++) {
    await assert.rejects(cancel(), { code: 'unresolved_payment' });
    await assert.rejects(next(), { code: 'unpaid_purchase_account_limit' });
    assert.deepEqual(state(), initial);
  }

  time += 60_000;
  assert.equal((await cancel()).cancelled, true);
  assert.equal(state()[0], 'cancelled');
  await assert.rejects(cancel(), { code: 'invalid_state' });
  assert.equal(state()[0], 'cancelled');

  const { signatures, sends } = askedOf(world, { node: setup.node, setupBroadcasts }, purchase);
  assert.deepEqual([signatures, sends, writesOf(setup.node).payments], [0, 0, 0]);
  assert.equal(world.coordinates.get(operationId), null);
});
