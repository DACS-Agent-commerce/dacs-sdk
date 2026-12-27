// A buyer program whose host ties its own binding to the wallet journal (host-session.mjs), closed and opened again after its seller
// session's key has ended, and after its approval has ended too. A paid purchase is reported and gets its one delivery with nothing signed
// or paid again. A purchase not paid yet is paid once while its approval lasts, and never after it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { NOW, payCompletedPurchase, prepareCompletedPurchase, protocolStatus, savedOperation, sellerRequestsOf, sellerRoutesOf, submitCompletedAgreement } from './client-purchase.mjs';
import { HOSTS } from './host-session.mjs';
import { askedOf, firstProgram, openProgram, payAndFinish, requestOf, run, snapshotOf, writesOf } from './restart-steps.mjs';

const { payments } = DACS_SELLER_HTTP_PATHS, SECOND = 1000;
const replayOnly = ({ init }) => new Headers(init.headers).get('x-dacs-replay-only');
const DELIVERED = ['Deliverable', 'FinalityCommitmentRecord', 'SettlementEvidence'];
const stateOf = (world, purchase) => { const { status, state } = savedOperation(world, purchase.operationId); return [status, state.protocol.stage]; };
/** The time at which a program opens again: a second after the end of the session key, or after the last end of the approval. */
const ENDS = {
  'the session key ended': ({ key, approval }) => { assert.ok(key + SECOND < approval, 'the key ends before the approval'); return key + SECOND; },
  'the session key and the approval ended': ({ approval }) => approval + SECOND,
};

/** A purchase of a tied host program with the seller's commitment, `{ setup, purchase, ends }`, on one clock that `setup.time.at` moves for the buyer, the seller and the node. */
async function committed(t, hostSession) {
  const time = { at: NOW }, now = () => time.at, setup = { ...await firstProgram(t, { hostSession, now, clock: { now }, changes: { now } }), time }, { world } = setup;
  const purchase = await prepareCompletedPurchase(world);
  await run(world, purchase);
  await submitCompletedAgreement(world, purchase);
  const { terms, state: { protocol: { sessionCommandCapability, sessionBegin, sessionDelegation } } } = savedOperation(world, purchase.operationId);
  const ends = { key: sessionCommandCapability.expiresAt, approval: Math.max(Date.parse(terms.approvalExpiresAt), sessionBegin.scope.expiresAt, sessionDelegation.payload.expiresAt) };
  return { setup, purchase, ends };
}

for (const [host, hostSession] of Object.entries(HOSTS)) for (const [when, end] of Object.entries(ENDS)) {
  test(`${host}: paid with the report lost and opened again once ${when}, a new program reports the payment and gets the one delivery`, async (t) => {
    const { setup, purchase, ends } = await committed(t, hostSession), { world, node, fixture, time } = setup, { fetchAsHost } = fixture;
    fixture.fetchAsHost = (options) => async (url, init) => {
      if (sellerRoutesOf([{ url, init }])[0] === payments) throw new TypeError('TEST no report reaches the seller');
      return fetchAsHost(options)(url, init);
    };
    const { sent } = await payCompletedPurchase(world, purchase);
    await world.service.reportWalletResult({ ...requestOf(purchase), txHash: sent.data.hash });
    fixture.fetchAsHost = fetchAsHost;
    const approval = snapshotOf(world, purchase), payment = world.coordinates.get(purchase.operationId);
    assert.deepEqual([stateOf(world, purchase), askedOf(world, setup, purchase).seller], [['settled_verified', 'payment-observed'], ['FinalityCommitmentRecord']], 'the seller knows of no payment');
    await world.close();
    time.at = end(ends);
    const again = await openProgram(t, setup);
    await again.service.protocolRecheck(requestOf(purchase));
    if (time.at < ends.approval) {
      const requests = sellerRequestsOf(again), [lookup] = requests, view = protocolStatus(again, purchase);
      assert.deepEqual(stateOf(again, purchase), ['settled_verified', 'payment-observed']);
      assert.deepEqual(askedOf(again, setup, purchase), { signatures: 0, routes: [payments], sends: 2, seller: ['FinalityCommitmentRecord'] });
      assert.deepEqual([replayOnly(lookup), lookup.status, lookup.signed, JSON.parse(lookup.text).error], ['1', 503, false, 'operation_uncertain']);
      assert.equal(view.lastAttempt.outcome, 'held');
      assert.equal(view.next, 'paid, delivery not confirmed yet; do not pay again (the seller has not confirmed the delivery; ask again later)');
      const { paymentProgress } = savedOperation(again, purchase.operationId).state.protocol;
      assert.deepEqual(paymentProgress, { requestId: JSON.parse(lookup.init.body).requestId, received: time.at, pause: 5 * SECOND, lookup: true, lateAfterLookup: true });
      assert.deepEqual([snapshotOf(again, purchase), again.coordinates.get(purchase.operationId)], [approval, payment]);
      time.at += 5 * SECOND;
      assert.equal(requests.length, 1, 'the report waits for the buyer to check again');
      await again.service.protocolRecheck(requestOf(purchase));
      assert.deepEqual(requests.map(replayOnly), ['1', null]);
      assert.deepEqual(requests[1].init.body, lookup.init.body);
      // A seller that is still working at the end of its answer time says so. The order stays held, and the next check asks after the saved pause.
      for (let checks = 0; stateOf(again, purchase)[1] !== 'delivery-ready' && checks < 6; checks++) {
        const held = savedOperation(again, purchase.operationId).state.protocol;
        assert.deepEqual([stateOf(again, purchase), held.attempts.at(-1).outcome], [['settled_verified', 'payment-observed'], 'held']);
        assert.deepEqual([snapshotOf(again, purchase), again.coordinates.get(purchase.operationId), askedOf(again, setup, purchase).signatures], [approval, payment, 0]);
        assert.ok(held.paymentProgress.pause >= SECOND, 'the next check has a saved pause to wait for');
        time.at = held.paymentProgress.received + held.paymentProgress.pause;
        await again.service.protocolRecheck(requestOf(purchase));
      }
    }
    assert.deepEqual(stateOf(again, purchase), ['settled_verified', 'delivery-ready']);
    const { signatures, routes, sends, seller } = askedOf(again, setup, purchase);
    assert.deepEqual([signatures, [...new Set(routes)], sends, seller, writesOf(node)], [0, [payments], 2, DELIVERED, { agreements: 1, payments: 1 }]);
    assert.deepEqual([snapshotOf(again, purchase), again.coordinates.get(purchase.operationId)], [approval, payment], 'the saved approval and the payment are as they were');
    await assert.rejects(payCompletedPurchase(again, purchase), { code: 'invalid_state' });
  });
}

test('not paid yet and opened again once the session key ended, a new program pays once and gets the delivery', async (t) => {
  const { setup, purchase, ends } = await committed(t, HOSTS.web), { world, node, time } = setup;
  await world.close();
  time.at = ENDS['the session key ended'](ends);
  const again = await openProgram(t, setup);
  // A seller that is still working at the end of its answer time holds the order for a pause on the purchase clock. The buyer checks again after it.
  const beforeCheck = ({ paymentProgress: held }) => { if (held) time.at = Math.max(time.at, held.received + held.pause); };
  await payAndFinish(again, purchase, node, { beforeCheck });
  assert.deepEqual(askedOf(again, setup, purchase).seller, DELIVERED);
});

test('not paid yet and opened again once the approval ended, a new program asks for no approval, pays nothing and asks the seller nothing', async (t) => {
  const { setup, purchase, ends } = await committed(t, HOSTS.web), { world, node, time } = setup, { sends, seller } = askedOf(world, setup, purchase);
  await world.close();
  time.at = ENDS['the session key and the approval ended'](ends);
  const again = await openProgram(t, setup);
  const refused = { code: 'invalid_state', message: 'purchase is expired' };
  await assert.rejects(again.service.issueApprovalChallenge({ ...requestOf(purchase), address: purchase.address }), refused);
  await assert.rejects(again.service.prepareHandoff(requestOf(purchase)), refused);
  assert.deepEqual([askedOf(again, setup, purchase), writesOf(node), again.coordinates.get(purchase.operationId)], [{ signatures: 0, routes: [], sends, seller }, { agreements: 1, payments: 0 }, null]);
});
