// A buyer program whose host builds the session itself and ties its binding to the wallet journal (host-session.mjs), closed after its
// payment and opened again on a new connection. Each step counts what the wallet signs, what the buyer sends and what the seller is
// asked. However often it is opened again, the purchase has one Agreement write, one payment, one begin and one delivery.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { payCompletedPurchase, prepareCompletedPurchase, savedOperation, submitCompletedAgreement } from './client-purchase.mjs';
import { HOSTS } from './host-session.mjs';
import { askedOf, firstProgram, heldBeforeReboot, loseAnswers, openProgram, refusesEachChange, requestOf, run, writesOf } from './restart-steps.mjs';

const { payments } = DACS_SELLER_HTTP_PATHS;
const DELIVERED = ['Deliverable', 'FinalityCommitmentRecord', 'SettlementEvidence'];
const stateOf = (world, purchase) => { const { status, state } = savedOperation(world, purchase.operationId); return [status, state.protocol.stage]; };

/** What the wallet keeps of `purchase`: its payment number, amount and transaction, and the journal's records but for the connection each was last read over. */
const keptBy = async (world, { operationId }) => JSON.parse(JSON.stringify({ payment: world.coordinates.get(operationId), journal: await world.journal.entries() },
  (key, value) => (key === 'connectionId' ? undefined : value)));

/** A purchase whose host-built program paid, never got the seller's answer and was closed: `{ setup, purchase, kept }`. */
async function paidWithoutAnswer(t, hostSession) {
  const setup = await firstProgram(t, { hostSession }), { world, node } = setup, purchase = await prepareCompletedPurchase(world);
  await run(world, purchase);
  await submitCompletedAgreement(world, purchase);
  const lost = loseAnswers(setup.fixture, payments), { sent } = await payCompletedPurchase(world, purchase);
  await world.service.reportWalletResult({ ...requestOf(purchase), txHash: sent.data.hash });
  lost.stop();
  assert.ok(lost.count >= 1, 'the seller was asked and its answer was lost');
  assert.deepEqual([stateOf(world, purchase), writesOf(node)], [['settled_verified', 'payment-observed'], { agreements: 1, payments: 1 }]);
  const kept = await keptBy(world, purchase);
  await world.close();
  return { setup, purchase, kept };
}

for (const [host, hostSession] of Object.entries(HOSTS)) {
  test(`${host}: stopped after the payment without the seller's answer, a new program refuses what was not approved and gets the one delivery`, async (t) => {
    const { setup, purchase, kept } = await paidWithoutAnswer(t, hostSession), { node } = setup, request = requestOf(purchase);
    const { seller } = askedOf(await openProgram(t, setup), setup, purchase);
    await refusesEachChange(t, setup, purchase, { other: /approval/ });
    await heldBeforeReboot(t, setup, purchase);
    const programs = [await openProgram(t, setup), await openProgram(t, setup)], [world] = programs;

    await t.test('no payment and no second Start come out of a new program', async () => {
      const refused = { code: 'invalid_state' };
      await assert.rejects(world.service.issueApprovalChallenge({ ...request, address: purchase.address }), refused);
      await assert.rejects(payCompletedPurchase(world, purchase), refused);
      await assert.rejects(world.service.agreementBeginRequest({ ...request, address: purchase.address }), refused);
      assert.deepEqual([askedOf(world, setup, purchase), writesOf(node)], [{ signatures: 0, routes: [], sends: 2, seller }, { agreements: 1, payments: 1 }]);
    });

    await t.test('two programs that nothing proves ended ask at the same time, and the seller delivers once', async () => {
      await Promise.all(programs.map((program) => program.service.protocolRecheck(request)));
      for (const program of programs) assert.deepEqual(stateOf(program, purchase), ['settled_verified', 'delivery-ready']);
      const [one, two] = programs.map((program) => askedOf(program, setup, purchase));
      assert.deepEqual([one.signatures, two.signatures, one.sends, one.seller], [0, 0, 2, DELIVERED]);
      assert.deepEqual([...new Set([...one.routes, ...two.routes])], [payments]);
      assert.deepEqual(writesOf(node), { agreements: 1, payments: 1 });
    });

    await t.test('no amount and no wallet number is freed: the wallet keeps what it kept when the payment was made', async () => {
      await assert.rejects(world.service.cancel({ accountId: purchase.accountId, operationId: purchase.operationId }), { code: 'invalid_state' });
      assert.deepEqual(await keptBy(world, purchase), kept);
    });

    await t.test('after the answer a new program signs, sends and is given nothing new', async (t) => {
      await Promise.all(programs.map((program) => program.close()));
      const again = await openProgram(t, setup);
      await again.service.protocolRecheck(request);
      assert.deepEqual(stateOf(again, purchase), ['settled_verified', 'delivery-ready']);
      assert.deepEqual(askedOf(again, setup, purchase), { signatures: 0, routes: [], sends: 2, seller: DELIVERED });
    });
  });
}
