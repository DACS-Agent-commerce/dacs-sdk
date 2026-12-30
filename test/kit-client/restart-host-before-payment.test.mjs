// A buyer program whose host builds the session itself and ties its binding to the wallet journal (host-session.mjs), closed before the
// payment and opened again on a new connection. Each step counts what the wallet signs, what the buyer sends and what the seller is asked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { prepareCompletedPurchase, savedOperation, signAsBuyer, submitCompletedAgreement } from './client-purchase.mjs';
import { HOSTS } from './host-session.mjs';
import { STEPS, askedOf, finishAgreement, firstProgram, heldBeforeReboot, loseAnswers, openProgram, payAndFinish, refuses, refusesEachChange, requestOf, run, snapshotOf, writesOf } from './restart-steps.mjs';

const { commitments, state } = DACS_SELLER_HTTP_PATHS;
const RENEWAL = /^approval_renewal_required$/, NETWORK = /^network_identity_mismatch$/, SCOPE = /^approval_scope_changed$/;
// Once the Agreement is written, another node or transport authority is no longer the one its write names, and a refused seller request is saved with its reason.
const UNSENT = /^proposal-publication: the current purchase approval does not authorize this seller request$|^the current purchase approval does not authorize this seller request$/;
const REFUSALS = { network: NETWORK, 'network node': NETWORK, 'transport authority': NETWORK, other: UNSENT };

for (const [host, hostSession] of Object.entries(HOSTS)) {
  test(`${host}: stopped after the Agreement write, a new program refuses what was not approved and completes the purchase as approved`, async (t) => {
    const setup = await firstProgram(t, { hostSession }), { node, world: first } = setup, purchase = await prepareCompletedPurchase(first);
    await run(first, purchase);
    const lost = loseAnswers(setup.fixture, commitments);
    await submitCompletedAgreement(first, purchase, { rechecks: 0 });
    lost.stop();
    assert.deepEqual([lost.count, savedOperation(first, purchase.operationId).status, writesOf(node)], [1, 'agreement_pending', { agreements: 1, payments: 0 }]);
    await t.test('refused: a second program while the first one runs', async (t) => {
      const second = await openProgram(t, setup);
      await refuses(second, setup, purchase, UNSENT);
      await second.close();
    });
    await first.close();
    await refusesEachChange(t, setup, purchase, REFUSALS);
    await t.test('refused: a holder that nothing proves gone, without a fresh approval', async (t) => {
      const restore = await heldBeforeReboot(t, setup, purchase), world = await openProgram(t, setup);
      try { await refuses(world, setup, purchase, RENEWAL); } finally { await world.close(); restore(); }
    });
    const world = await openProgram(t, setup);
    await assert.rejects(world.service.agreementBeginRequest({ ...requestOf(purchase), address: purchase.address }), { code: 'invalid_state' });
    await finishAgreement(world, purchase);
    assert.deepEqual(askedOf(world, setup, purchase), { signatures: 0, routes: [state, state, commitments], sends: 1, seller: ['FinalityCommitmentRecord'] });
    await payAndFinish(world, purchase, node);
    const { signatures, sends } = askedOf(world, setup, purchase);
    assert.deepEqual({ signatures, sends }, { signatures: 2, sends: 2 }, 'the payment approval and the payment, once each');
  });

  test(`${host}: stopped before the Agreement, a new program refuses what was not approved and needs one fresh approval when nothing proves the earlier one ended`, async (t) => {
    const setup = await firstProgram(t, { hostSession }), purchase = await prepareCompletedPurchase(setup.world);
    await run(setup.world, purchase, { to: 'delegation signed' });
    const presentationSignature = signAsBuyer(setup.world, purchase.presentation), accept = (program) => program.service.agreementIdentityAccept({ ...requestOf(purchase), presentationSignature });
    await setup.world.close();
    await refusesEachChange(t, setup, purchase, { network: NETWORK, other: SCOPE }, accept);
    await heldBeforeReboot(t, setup, purchase);
    const world = await openProgram(t, setup);
    await refuses(world, setup, purchase, RENEWAL, accept);
    const { challengeId, message } = await world.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address });
    const renewed = await world.service.approve({ ...requestOf(purchase), challengeId, signature: signAsBuyer(world, message) });
    assert.deepEqual([renewed.payload, renewed.operation.status], [null, 'agreement_pending'], 'the fresh approval opens no payment');
    assert.equal(snapshotOf(world, purchase).holder.instance, world.journal.instance);
    await t.test('no second Start comes out of a new program: the saved begin answers and the seller is not asked', async () => {
      const again = await world.service.agreementBeginRequest({ ...requestOf(purchase), address: purchase.address });
      assert.equal(again.message, purchase.begin);
      const { claim } = savedOperation(world, purchase.operationId).state.protocol.sessionBegin;
      const { operation } = await world.service.agreementBeginAccept({ ...requestOf(purchase), buyerProofSignature: signAsBuyer(world, again.message) });
      assert.deepEqual([operation.state.protocol.sessionBegin.claim, askedOf(world, setup, purchase).routes], [claim, []]);
    });
    await accept(world);
    await STEPS['context accepted'](world, purchase);
    assert.deepEqual(writesOf(setup.node), { agreements: 0, payments: 0 });
  });
}
