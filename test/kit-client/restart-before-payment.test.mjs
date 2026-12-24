// A buyer program that stops between the start of its Agreement and its verified payment, and its restart: the real wallet session is
// opened again over the same database and wallet journal, so its connection is new. Every purchase ends with one Agreement write and
// one payment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { payCompletedPurchase, prepareCompletedPurchase, protocolStatus, savedOperation, sellerRequestsOf, sellerRoutesOf, submitCompletedAgreement } from './client-purchase.mjs';
import { STEPS, finishAgreement, firstProgram, heldBeforeReboot, payAndFinish, requestOf, restart, run, snapshotOf, writesOf } from './restart-steps.mjs';

const { commitments } = DACS_SELLER_HTTP_PATHS;
const commitAsks = (world) => sellerRoutesOf(sellerRequestsOf(world)).filter((route) => route === commitments).length;
const broadcastOf = (row) => { const call = row.body?.params?.[0]; return call?.extra === 'broadcastTx' ? call.data.response.data.transaction : null; };
const DEADLINES = ['originalDeadline', 'currentDeadline', 'expiresAt', 'signedRev'];
const deadlinesOf = (world, purchase) => DEADLINES.map((name) => snapshotOf(world, purchase)[name]);

/** Holds the inclusion of each write from now on; the returned function lets the node show them again. */
function holdInclusions(node) {
  const held = [];
  node.reply = async (row) => { const tx = broadcastOf(row); if (tx) { held.push(tx.hash); node.holdInclusion(tx.hash); } return undefined; };
  return () => { node.reply = null; held.forEach((hash) => node.releaseInclusion(hash)); };
}

test('a program that restarts after every step from the begin proof to the planned Agreement completes its purchase', async (t) => {
  const setup = await firstProgram(t);
  let { world } = setup, signed = null;
  const purchase = await prepareCompletedPurchase(world);
  for (const [name, step] of Object.entries(STEPS)) {
    await t.test(name, async () => { await step(world, purchase); });
    if (name === 'delegation signed') signed = deadlinesOf(world, purchase);
    world = await restart(t, setup, world);
  }
  assert.deepEqual(writesOf(setup.node), { agreements: 0, payments: 0 });
  await submitCompletedAgreement(world, purchase);
  assert.deepEqual(deadlinesOf(world, purchase), signed, 'no restart changed a deadline or the signed delegation');
  await payAndFinish(world, purchase, setup.node);
});

test('a restart after the Agreement is on the chain and before the seller was asked to commit completes the purchase', async (t) => {
  const setup = await firstProgram(t), { node } = setup, purchase = await prepareCompletedPurchase(setup.world);
  await run(setup.world, purchase);
  const release = holdInclusions(node);
  await submitCompletedAgreement(setup.world, purchase);
  assert.deepEqual(writesOf(node), { agreements: 1, payments: 0 });
  assert.equal(commitAsks(setup.world), 0, 'the seller was not asked to commit yet');
  const world = await restart(t, setup, setup.world);
  release();
  await finishAgreement(world, purchase);
  assert.equal(commitAsks(world), 1);
  await payAndFinish(world, purchase, node);
});

test('a restart after the seller committed and its answer was lost gets the receipt again and completes the purchase', async (t) => {
  const setup = await firstProgram(t), { node, fixture } = setup, purchase = await prepareCompletedPurchase(setup.world);
  let lost = 0;
  const losing = { ...fixture, fetchAsHost: (options) => {
    const send = fixture.fetchAsHost(options);
    return async (url, init) => {
      const answer = await send(url, init);
      if (sellerRoutesOf([{ url, init }])[0] !== commitments) return answer;
      lost++;
      throw new TypeError('TEST the answer was lost');
    };
  } };
  const first = await restart(t, setup, setup.world, { fixture: losing });
  await run(first, purchase);
  await submitCompletedAgreement(first, purchase);
  assert.ok(lost >= 1, 'a commit answer was lost');
  assert.equal(savedOperation(first, purchase.operationId).state.protocol.sellerReceipt, undefined);
  const world = await restart(t, setup, first);
  await finishAgreement(world, purchase);
  assert.ok(savedOperation(world, purchase.operationId).state.protocol.sellerReceipt, 'the receipt is saved after the restart');
  await payAndFinish(world, purchase, node);
});

for (const restarted of ['program', 'machine']) {
  test(`a restart of the ${restarted} after the seller receipt and before the payment completes the purchase with its one payment approval`, async (t) => {
    const setup = await firstProgram(t), purchase = await prepareCompletedPurchase(setup.world);
    await run(setup.world, purchase);
    await submitCompletedAgreement(setup.world, purchase);
    const { status, state: { protocol } } = savedOperation(setup.world, purchase.operationId);
    assert.equal(status, 'awaiting_approval');
    assert.ok(protocol.sellerReceipt, 'the seller receipt is saved');
    const world = await restart(t, setup, setup.world);
    if (restarted === 'machine') await heldBeforeReboot(t, setup, purchase);
    await payAndFinish(world, purchase, setup.node);
  });
}

test('a restart after the payment was signed, with an unknown outcome, only reads', async (t) => {
  const setup = await firstProgram(t), { node } = setup, purchase = await prepareCompletedPurchase(setup.world);
  await run(setup.world, purchase);
  await submitCompletedAgreement(setup.world, purchase);
  const release = holdInclusions(node);
  // The program stops here: it never reports what the wallet answered.
  const answer = await payCompletedPurchase(setup.world, purchase).then(() => 'sent', (error) => error.message);
  assert.equal(writesOf(node).payments, 1, answer);
  // The seller writes on the same node, so only the buyer's own transactions count.
  const buyerSends = () => node.broadcasts.filter((tx) => tx.content.from === purchase.address).length;
  const sent = buyerSends(), world = await restart(t, setup, setup.world), asked = sellerRequestsOf(world).length;
  assert.equal(sent, 2, 'the Agreement and the payment');
  assert.equal(savedOperation(world, purchase.operationId).status, 'payment_handoff');
  const again = await world.service.prepareHandoff(requestOf(purchase));
  assert.deepEqual([again.payload, again.refused], [null, 'native_payment_already_issued']);
  await assert.rejects(world.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address }), { code: 'invalid_state' });
  await world.service.protocolRecheck(requestOf(purchase));
  assert.notEqual(savedOperation(world, purchase.operationId).status, 'settled_verified', 'the outcome stays unknown while the node shows no transfer');
  assert.equal(sellerRequestsOf(world).length, asked, 'the seller was asked for nothing');
  release();
  let status;
  for (let i = 0; i < 8 && status !== 'settled_verified'; i++) ({ operation: { status } } = await world.service.protocolRecheck(requestOf(purchase)));
  assert.equal(status, 'settled_verified', 'the transfer was read back');
  assert.ok(protocolStatus(world, purchase).payment, 'the payment has its receipt');
  assert.equal(buyerSends(), sent, 'the buyer sent nothing after the restart');
  assert.equal(world.approver.seen.length, 0, 'the wallet was asked for nothing after the restart');
  assert.deepEqual(writesOf(node), { agreements: 1, payments: 1 });
});
