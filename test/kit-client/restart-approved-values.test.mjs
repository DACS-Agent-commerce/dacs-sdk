// A buyer program that is opened again between the seller's commitment and the payment. The payment approval is asked for, and the payment
// handed to the wallet, only when everything approved but the connection is as saved. Each refused case has its own copy of the closed files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { prepareCompletedPurchase, savedOperation, signAsBuyer, submitCompletedAgreement } from './client-purchase.mjs';
import { webSession } from './host-session.mjs';
import { CHANGED_VALUES, askedOf, changedProgram, copyFiles, firstProgram, openProgram, payAndFinish, requestOf, run, snapshotOf, writesOf } from './restart-steps.mjs';

const REFUSAL = 'this purchase was approved under other values than this program has, or it was saved without them, so no payment was started; nothing was signed or sent. Cancel it and prepare a new purchase';
const SCOPE = 'approval_scope_changed', NETWORK = 'network_identity_mismatch', ENDED = 'terms_changed';
// What answers before the saved approval is compared, as [code, status]: the Listing, read again, names the amount and the payee, and the network
// is compared next; either ends the purchase. An approved payment is handed out only over the node and authority of its Agreement.
const EARLIER = {
  awaiting_approval: { amount: [ENDED, ENDED], payee: [ENDED, ENDED], network: [NETWORK, ENDED] },
  approved: { amount: [undefined, ENDED], payee: [undefined, ENDED], network: [NETWORK, 'approved'], 'network node': [NETWORK, 'approved'], 'transport authority': [NETWORK, 'approved'] },
};

/** A first program with a prepared purchase. `chain.numbered` false makes its chain reader refuse the wallet's account number. */
async function startedPurchase(t, options = {}) {
  const chain = { numbered: true };
  const chainFor = (composition) => {
    const reader = composition.transport.chainReader();
    return { ...reader, getAddressNonce: async (...args) => { if (!chain.numbered) throw new Error('TEST no account number'); return reader.getAddressNonce(...args); } };
  };
  const setup = await firstProgram(t, { ...options, chainFor });
  return { setup, chain, purchase: await prepareCompletedPurchase(setup.world) };
}

/** Brings the purchase to `awaiting_approval` or, with its approval signed and no payment handed out, to `approved`, and closes the program. */
async function closedAt(state, { setup: { world }, chain, purchase }) {
  await run(world, purchase);
  await submitCompletedAgreement(world, purchase);
  if (state === 'approved') {
    const { challengeId, message } = await world.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address });
    chain.numbered = false;
    await assert.rejects(world.service.approve({ ...requestOf(purchase), challengeId, signature: signAsBuyer(world, message) }), /TEST no account number/);
    chain.numbered = true;
  }
  assert.equal(savedOperation(world, purchase.operationId).status, state);
  await world.close();
}

/** Throws unless `world` refuses the next payment step with `code` and leaves the purchase at `status`, with nothing signed, sent, numbered or handed out. */
async function refusesPayment(world, setup, purchase, state, [code, status] = [SCOPE, state]) {
  const saved = () => savedOperation(world, purchase.operationId), before = canonicalize(saved().state), { sends, seller } = askedOf(world, setup, purchase);
  const step = state === 'approved' ? world.service.prepareHandoff(requestOf(purchase)) : world.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address });
  const answer = await step.then(({ refused, refusal, payload, challengeId }) => [refused, refusal, payload ?? challengeId ?? null], (error) => [error.code, error.message, null]);
  assert.deepEqual([answer[0], answer[2]], [code, null]);
  if (code === SCOPE) assert.equal(answer[1], REFUSAL);
  assert.equal(saved().status, status);
  assert.equal(world.coordinates.get(purchase.operationId), null, 'no account number is reserved');
  assert.deepEqual(askedOf(world, setup, purchase), { signatures: 0, routes: [], sends, seller });
  if (status === ENDED) return;
  assert.ok(canonicalize(saved().state) === before, 'the saved purchase is unchanged');
  assert.equal((await world.service.cancel({ accountId: purchase.accountId, operationId: purchase.operationId })).cancelled, true);
}

for (const state of ['awaiting_approval', 'approved']) {
  test(`at ${state}, a new program starts no payment while an approved value differs, and pays once with everything as approved`, async (t) => {
    const started = await startedPurchase(t), { setup, purchase } = started;
    await closedAt(state, started);
    for (const name of Object.keys(CHANGED_VALUES)) {
      await t.test(`refused: another ${name}`, async (t) => {
        const files = copyFiles(setup, name), { world } = await changedProgram(t, files, purchase, name);
        try { await refusesPayment(world, files, purchase, state, EARLIER[state][name]); } finally { await world.close(); }
      });
    }
    const world = await openProgram(t, setup), saved = snapshotOf(world, purchase);
    await payAndFinish(world, purchase, setup.node, { approved: state === 'approved' });
    const { signatures, sends } = askedOf(world, setup, purchase);
    assert.deepEqual({ signatures, sends }, { signatures: state === 'approved' ? 1 : 2, sends: 2 }, 'the payment, with its approval when that was not signed before');
    assert.deepEqual(snapshotOf(world, purchase).valuesDigest, saved.valuesDigest);
  });

  test(`at ${state}, a purchase whose session was never tied to its wallet journal is not paid over a new connection`, async (t) => {
    const started = await startedPurchase(t, { hostSession: (parts) => webSession({ ...parts, tied: false }) }), { setup, purchase } = started;
    await closedAt(state, started);
    const world = await openProgram(t, setup);
    assert.equal(snapshotOf(world, purchase).recoveryDigest, null);
    await refusesPayment(world, setup, purchase, state);
    assert.deepEqual(writesOf(setup.node), { agreements: 1, payments: 0 });
  });
}
