// A buyer program opened again after the seller's commitment needs the saved values for approval, handoff and the wallet guard.
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { walletLane } from '../../packages/dacs-client/src/wallet/wallet-lane.mjs';
import { prepareCompletedPurchase, savedOperation, sendNativePayment, signAsBuyer, submitCompletedAgreement } from './client-purchase.mjs';
import { webSession } from './host-session.mjs';
import { createProtocolPurchases } from '../../packages/dacs-client/src/dacs/protocol-purchases.mjs';
import { CHANGED_VALUES, FEE_LIMITS, askedOf, changedProgram, copyFiles, editSaved, firstProgram, heldBeforeReboot, openProgram, payAndFinish, requestOf, restart, run, snapshotOf, writesOf } from './restart-steps.mjs';
import { releasedPurchase } from './released-purchase.mjs';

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

async function signedAnswer(world, purchase) {
  const request = requestOf(purchase);
  const { challengeId, message } = await world.service.issueApprovalChallenge({ ...request, address: purchase.address });
  return { ...request, challengeId, signature: signAsBuyer(world, message) };
}

function approvalRows({ paths }, { operationId, challengeId }) {
  const db = new DatabaseSync(paths.dbPath, { readOnly: true });
  try {
    const { consumed_at, consumed_by } = db.prepare('SELECT consumed_at, consumed_by FROM challenges WHERE id = ?').get(challengeId);
    const approvals = db.prepare('SELECT challenge_id FROM approvals WHERE operation_id = ?').all(operationId);
    return { used: consumed_at !== null, by: consumed_by, approvals: approvals.map(row => row.challenge_id) };
  } finally { db.close(); }
}

async function refusedAnswer(world, setup, purchase, answer, refusal = { code: SCOPE, message: REFUSAL }) {
  const before = savedOperation(world, purchase.operationId), asked = askedOf(world, setup, purchase);
  await assert.rejects(world.service.approve(answer), refusal);
  assert.deepEqual(approvalRows(setup, answer), { used: false, by: null, approvals: [] });
  assert.deepEqual(savedOperation(world, purchase.operationId), before);
  assert.equal(world.coordinates.get(purchase.operationId), null);
  assert.deepEqual(askedOf(world, setup, purchase), asked);
}

test('a payment challenge survives a restart and is consumed once with the approved values', async (t) => {
  const { setup, purchase } = await startedPurchase(t);
  await run(setup.world, purchase);
  await submitCompletedAgreement(setup.world, purchase);
  const answer = await signedAnswer(setup.world, purchase);
  await setup.world.close();
  for (const name of Object.keys(CHANGED_VALUES)) {
    await t.test(name, async (t) => {
      const { world, restore } = await changedProgram(t, setup, purchase, name);
      try { await refusedAnswer(world, setup, purchase, answer); } finally { await world.close(); restore?.(); }
    });
  }
  await t.test('another buyer', async (t) => {
    const world = await openProgram(t, setup, { hostSession: parts => webSession({ ...parts, buyer: setup.fixture.sellerClaim }) });
    await refusedAnswer(world, setup, purchase, answer);
  });
  const world = await openProgram(t, setup), rival = await openProgram(t, setup);
  const programs = [world, rival];
  const results = await Promise.allSettled(programs.map(program => program.service.approve(answer)));
  const winner = results.findIndex(result => result.status === 'fulfilled');
  assert.notEqual(winner, -1);
  const handoff = results[winner].value, other = results[1 - winner];
  assert.equal(handoff.operation.status, 'payment_handoff');
  assert.equal(other.status, 'rejected');
  assert.equal(other.reason.code, 'invalid_state');
  assert.deepEqual(approvalRows(setup, answer), { used: true, by: purchase.operationId, approvals: [answer.challengeId] });
  const paying = programs[winner];
  await paying.guardPayment(purchase, handoff);
  const sent = await sendNativePayment(paying, { method: 'sendTransaction', params: [handoff.payload] }, { operationId: purchase.operationId });
  assert.equal(sent.success, true);
  assert.deepEqual(writesOf(setup.node), { agreements: 1, payments: 1 });
});

test('a renewal before commitment requires the approved values and the connection named in the challenge', async (t) => {
  const { setup, purchase } = await startedPurchase(t);
  await run(setup.world, purchase, { to: 'delegation signed' });
  await setup.world.close();
  await heldBeforeReboot(t, setup, purchase);
  const holder = await openProgram(t, setup), answer = await signedAnswer(holder, purchase);
  const { world: changed } = await changedProgram(t, setup, purchase, 'write fee');
  await refusedAnswer(changed, setup, purchase, answer, { code: SCOPE, message: 'The approved values differ or are missing. No payment was started. This purchase can continue only with the approved values.' });
  const rival = await restart(t, setup, changed);
  await refusedAnswer(rival, setup, purchase, answer, { code: 'binding_mismatch' });
  const renewed = await holder.service.approve(answer);
  assert.deepEqual([renewed.operation.status, renewed.payload], ['agreement_pending', null]);
  assert.equal(snapshotOf(holder, purchase).holder.instance, holder.journal.instance);
  assert.deepEqual(approvalRows(setup, answer), { used: true, by: purchase.operationId, approvals: [] });
  assert.deepEqual(writesOf(setup.node), { agreements: 0, payments: 0 });
});

const guardKey = ({ terms }) => walletLane({ network: terms.network, chainIdentity: terms.domain.chainIdentity, address: terms.buyer.wallet });
const alreadyIssued = { code: 'native_payment_already_issued' };

async function handedOut(t, options) {
  const { setup, purchase } = await startedPurchase(t, options), { world } = setup;
  await run(world, purchase);
  await submitCompletedAgreement(world, purchase);
  const request = requestOf(purchase);
  const { challengeId, message } = await world.service.issueApprovalChallenge({ ...request, address: purchase.address });
  const handoff = await world.service.approve({ ...request, challengeId, signature: signAsBuyer(world, message) });
  assert.equal(handoff.operation.status, 'payment_handoff');
  assert.ok(handoff.payload);
  await world.close();
  return { setup, purchase, handoff };
}

// The program over its own reader of the relay, which never took a payment.
const withRelayReader = { protocolFor: (parts) => createProtocolPurchases({ ...parts, dacsProtocol: { ...parts.dacsProtocol, signedLane: () => 'unsigned' } }) };

async function refusesGuard(world, setup, purchase, handoff, code = SCOPE, relayUnread = false) {
  const { operationId, accountId, address } = purchase, key = guardKey(handoff.operation);
  const saved = () => world.ops.get(accountId, operationId), before = saved(), coords = world.coordinates.get(operationId);
  const asked = askedOf(world, setup, purchase);
  const refusal = { code: SCOPE, message: 'The approved values differ or are missing. This payment was already handed out and may have been sent: do not pay again. The purchase can continue only with the approved values. If they were not saved or the approval has ended, ' + (relayUnread ? 'start this program with the reader of the relay that sends its payments, then ' : '') + 'cancel the purchase. This ends the hold only when the wallet\'s records prove that nothing was sent.' };
  await assert.rejects(world.service.nativePaymentLane({ ...requestOf(purchase), key }), code === SCOPE ? refusal : { code });
  if (code === SCOPE) assert.ok(world.ops.history(operationId).some(({ type, data }) => type === 'commitment_recheck_refused' && data.stage === 'wallet-native-lane-read' && data.reason === SCOPE));
  // Even with the original operation, the protocol checks the row it reads under the wallet locks.
  await assert.rejects(world.protocol.readNativePaymentLane(handoff.operation, key), refusal);
  assert.deepEqual([saved().status, saved().state.protocol.nativePaymentLaneIssued], ['payment_handoff', undefined]);
  assert.deepEqual(saved().state, before.state);
  assert.deepEqual(world.coordinates.get(operationId), coords);
  assert.equal(coords.expectedNonce, handoff.payload.content.nonce);
  assert.deepEqual(world.coordinates.unresolvedForSender(address, '', ['payment_handoff']).map(row => row.operationId), [operationId]);
  assert.deepEqual(askedOf(world, setup, purchase), { ...asked, signatures: 0, routes: [] });
  assert.deepEqual(writesOf(setup.node), { agreements: 1, payments: 0 });
}

async function cancelAndStartNext(world, { accountId, operationId, address }) {
  const next = () => prepareCompletedPurchase(world, 'TEST-next-purchase');
  await assert.rejects(next(), { code: 'unresolved_payment' });
  const result = await world.service.cancel({ accountId, operationId });
  assert.deepEqual([result.cancelled, result.operation.status], [true, 'cancelled']);
  const purchase = await next();
  assert.equal(purchase.address, address);
  assert.notEqual(purchase.operationId, operationId);
  assert.equal(savedOperation(world, purchase.operationId).status, 'agreement_pending');
}

test('after handoff a restarted program holds the number and issues no guard while an approved value differs', async (t) => {
  const { setup, purchase, handoff } = await handedOut(t);
  for (const name of [...Object.keys(FEE_LIMITS), 'network node', 'transport authority', 'wallet journal']) {
    await t.test(name, async (t) => {
      const files = copyFiles(setup, name), { world } = await changedProgram(t, files, purchase, name);
      await refusesGuard(world, files, purchase, handoff);
    });
  }
  for (const name of ['network', 'amount', 'payee']) {
    await t.test(name, async (t) => {
      const files = copyFiles(setup, name);
      // Keep the approval's terms hash so the comparison reaches the terms themselves.
      editSaved(files, purchase, fields => CHANGED_VALUES[name].edit({ ...fields, row: { ...fields.row } }));
      const world = await openProgram(t, files);
      await refusesGuard(world, files, purchase, handoff, name === 'network' ? NETWORK : SCOPE);
    });
  }
  await t.test('another buyer', async (t) => {
    const files = copyFiles(setup, 'buyer');
    const world = await openProgram(t, files, { hostSession: parts => webSession({ ...parts, buyer: setup.fixture.sellerClaim }) });
    await refusesGuard(world, files, purchase, handoff, SCOPE, true);
  });
  await t.test('a new session without a journal tie', async (t) => {
    const files = copyFiles(setup, 'untied');
    const world = await openProgram(t, files, { hostSession: parts => webSession({ ...parts, tied: false }) });
    await refusesGuard(world, files, purchase, handoff, SCOPE, true);
  });
  await t.test('no saved digest of terms and limits', async (t) => {
    const files = copyFiles(setup, 'digest');
    editSaved(files, purchase, ({ snapshot }) => { delete snapshot.valuesDigest; });
    const world = await openProgram(t, files);
    await refusesGuard(world, files, purchase, handoff);
    await cancelAndStartNext(world, purchase);
  });
});

test('a session begun without a journal tie gives no wallet guard on a new connection', async (t) => {
  const { setup, purchase, handoff } = await handedOut(t, { hostSession: parts => webSession({ ...parts, tied: false }) });
  const files = copyFiles(setup, 'reader'), reading = await openProgram(t, files, withRelayReader);
  await refusesGuard(reading, files, purchase, handoff);
  await reading.close();
  const world = await openProgram(t, setup);
  assert.equal(snapshotOf(world, purchase).recoveryDigest, null);
  await refusesGuard(world, setup, purchase, handoff, SCOPE, true);
  // Without a reader of its relay the program cannot show that nothing was sent, so a cancel keeps the hold.
  const kept = await world.service.cancel({ accountId: purchase.accountId, operationId: purchase.operationId });
  assert.deepEqual([kept.cancelled, kept.operation.status], [false, 'payment_uncertain']);
  await cancelAndStartNext(await restart(t, setup, world, withRelayReader), purchase);
});

test('restoring the approved values gives one guard for the original payload and one payment through delivery', async (t) => {
  const { setup, purchase, handoff } = await handedOut(t), request = requestOf(purchase);
  const { world: changed } = await changedProgram(t, setup, purchase, 'write fee');
  await refusesGuard(changed, setup, purchase, handoff);
  const world = await restart(t, setup, changed);
  const again = await world.service.prepareHandoff(request);
  assert.deepEqual([again.payload, again.refused], [null, alreadyIssued.code]);
  await world.guardPayment(purchase, handoff);
  await assert.rejects(world.service.nativePaymentLane({ ...request, key: guardKey(handoff.operation) }), alreadyIssued);
  assert.equal(world.ops.history(purchase.operationId).filter(event => event.type === 'protocol_native_wallet_guard_issued').length, 1);
  const sent = await sendNativePayment(world, { method: 'sendTransaction', params: [handoff.payload] }, { operationId: purchase.operationId });
  assert.equal(sent.success, true);
  let { operation } = await world.service.reportWalletResult({ ...request, txHash: sent.data.hash });
  for (let i = 0; i < 8 && operation.state.protocol.stage !== 'delivery-ready'; i++) ({ operation } = await world.service.protocolRecheck(request));
  assert.deepEqual([operation.status, operation.state.protocol.stage], ['settled_verified', 'delivery-ready']);
  assert.equal(askedOf(world, setup, purchase).signatures, 1);
  assert.deepEqual(writesOf(setup.node), { agreements: 1, payments: 1 });
});

test('a released purchase with its guard issued stays available for payment readback only', async (t) => {
  const setup = await releasedPurchase(t, 'handed out'), { purchase } = setup, world = await openProgram(t, setup);
  const saved = savedOperation(world, purchase.operationId);
  assert.equal(saved.state.protocol.nativePaymentLaneIssued, true);
  assert.equal(snapshotOf(world, purchase).valuesDigest, undefined);
  await assert.rejects(world.service.nativePaymentLane({ ...requestOf(purchase), key: guardKey(saved) }), alreadyIssued);
  assert.deepEqual(savedOperation(world, purchase.operationId).state, saved.state);
  assert.deepEqual(writesOf(setup.node), { agreements: 1, payments: 1 });
});
