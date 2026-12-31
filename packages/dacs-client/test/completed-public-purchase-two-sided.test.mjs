import { twoSidedHostSource as hostSource } from '../../dacs-seller/test/helpers/two-sided-own-run.mjs';
// The purchase driver on a saved two-sided order: the order carries the two-sided mark and the seller's admission from the buyer's own list,
// and the real paid seller host answers. The driver finds the order already committed; its wallet pays on the host's node.
import { approved, digestOf, policy } from './helpers/approved-policy.mjs';
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const { committedPurchase } = await import('./helpers/paid-access-world.mjs');
const { effectsOf, protocolOf } = await import('./helpers/paid-receipt-steps.mjs');
const { driveCompletedPublicPurchase: drive } = await import('../src/index.mjs');
const { AGREEMENT_CONTEXT_SOURCE } = await import('../src/dacs/agreement-context-consumer.mjs');

approved.push(digestOf(policy));

// One committed order. `inputs(changes)` are the driver's inputs over the running service, with some of its methods replaced.
async function committed(t) {
  const { b, p } = await committedPurchase(t, { agreementContext: AGREEMENT_CONTEXT_SOURCE, world: { checked: policy, connectionWaitFactor: 6,
    paidHost: { hostSource, nativeOptions: { vetMode: 'counterparty', policyDigest: digestOf(policy) } } } });
  await b.savedAsChecked(p);
  const { terms, status, state: { protocol } } = b.stored(p.id);
  assert.deepEqual([status, protocol.stage, terms.protocol.partyCheck, Boolean(protocol.versionAdmission)], ['awaiting_approval', 'seller-committed', 'two-sided', true]);
  const calls = [], paid = { asked: 0 };
  const wallet = { getPublicAccount: () => ({ address: b.address }), async request({ method, params: [value] }) {
    if (method === 'sign') return { success: true, data: { signature: b.native.buyerKey.signBytes(Buffer.from(value)).toString('hex') } };
    paid.asked++;
    if (paid.refuse) return { success: false, error: paid.refuse };
    await b.captureBinding();
    return { success: true, data: { hash: b.buyerPays(p) } };
  } };
  const service = (changes) => Object.fromEntries(Object.entries({ ...b.service, prepare: async () => ({ operation: b.stored(p.id), openPaidOrders: [] }), ...changes })
    .map(([name, method]) => [name, typeof method === 'function' ? (...args) => { calls.push(name); return method(...args); } : method]));
  const { listingId, version, contentHash } = terms.listing, sellerOrigin = terms.protocol.sellerAgent;
  const inputs = (changes = {}) => ({ sellerOrigin, purchaseService: service(changes), protocolPurchases: b.protocol, wallet, accountId: b.stored(p.id).accountId,
    chain: { network: terms.network, pinnedIdentity: terms.domain.chainIdentity }, handoffTokenFor: () => p.token, authorizePaidSend: async () => ({}),
    listing: { listingId, version, contentHash, seller: terms.seller.claim, endpoint: sellerOrigin, provenance: { source: 'TEST' } } });
  return { b, p, calls, paid, inputs, count: (name) => calls.filter((called) => called === name).length };
}

// The driver waits on the computer's clock. It runs from the world's time here, and `sync` brings both parties' clocks to it.
function runningClock(t, b) {
  const at = b.now(), from = performance.now();
  t.mock.method(Date, 'now', () => at + Math.floor(performance.now() - from));
  return () => b.advanceBoth(Math.max(0, Date.now() - b.now()));
}
// The world's ordinary seller never answers that its payment record is still being written, so the test puts that answer into the reply.
function recordPending(answer, retryAt) {
  const pending = structuredClone(answer);
  Object.assign(pending.operation.state.protocol, { stage: 'delivered-evidence-pending', deliveredPending: { retryAt } });
  return pending;
}

test('the driver waits for the receipt of one reported transfer within its payment budget, and a second run pays nothing', async (t) => {
  const w = await committed(t), { b, p } = w, sync = runningClock(t, b);
  let retryAt = 0;
  const result = await drive(w.inputs({
    async reportWalletResult(args) {
      const answer = await b.service.reportWalletResult(args);
      retryAt = Date.now() + 1000;
      return recordPending(answer, retryAt);
    },
    protocolRecheck(args) {
      assert.ok(retryAt > 0 && Date.now() >= retryAt, 'the receipt check waits for retryAt');
      sync();
      return b.service.protocolRecheck(args);
    },
  }));
  assert.equal(result.transcript.deliverable.status, 'delivered');
  assert.deepEqual([b.stored(p.id).status, effectsOf(b, p).transfers, w.paid.asked, w.count('reportWalletResult')], ['settled_verified', 1, 1, 1]);

  // The first check of a second run can be the one that starts the payment record. The driver waits for that record as well.
  const effects = effectsOf(b, p);
  const again = (wait) => {
    w.calls.length = 0;
    let due;
    return w.inputs({
      async verifyDeal(args) {
        const answer = await b.service.verifyDeal(args);
        if (due) return answer;
        due = Date.now() + wait;
        return recordPending(answer, due);
      },
      protocolRecheck(args) {
        assert.ok(Date.now() >= due, 'the check waits for retryAt');
        sync();
        return b.service.protocolRecheck(args);
      },
    });
  };
  const checks = () => w.calls.filter((name) => ['verifyDeal', 'protocolRecheck'].includes(name));
  assert.deepEqual(await drive(again(50)), result);
  assert.deepEqual(checks(), ['verifyDeal', 'protocolRecheck', 'verifyDeal']);
  await assert.rejects(drive(again(241_000)), { code: 'deliverable_unverified' });
  assert.deepEqual(checks(), ['verifyDeal']);
  assert.deepEqual([effectsOf(b, p), w.paid.asked], [effects, 1]);
});

test('a driver that comes back after the payment time asks for no payment', async (t) => {
  const w = await committed(t), { b, p } = w;
  b.failWrites(({ data }) => data?.proofStart !== undefined);
  await assert.rejects(drive(w.inputs()), { code: 'payment_unverified' });
  b.failWrites(null);
  assert.equal(b.stored(p.id).status, 'approved');
  b.restart();
  await assert.rejects(drive(w.inputs({ prepareHandoff: () => ({ payload: null, refused: 'pay_time_over', refusal: 'Check the purchase status.' }) })),
    { code: 'pay_time_over', message: /Check the purchase status/ });
  // The payment clock already ran on from the approval, so the 15 minutes are passed by a second.
  b.advanceBoth(901_000);
  t.mock.method(Date, 'now', () => b.now());
  b.restart();
  await assert.rejects(drive(w.inputs()), { code: 'invalid_state', message: /expired/ });
  assert.deepEqual([b.stored(p.id).status, w.paid.asked, effectsOf(b, p).transfers], ['expired', 0, 0]);
});

test('a driver whose wallet ran out of time asks it once and ends as waiting for a check', async (t) => {
  const w = await committed(t), { b, p } = w;
  w.paid.refuse = { code: 'pay_time_over', message: 'TEST' };
  await assert.rejects(drive(w.inputs()), (error) => error.code === 'payment_unresolved' && error.cause?.code === 'pay_time_over');
  assert.deepEqual([w.paid.asked, w.count('reportWalletResult'), effectsOf(b, p).transfers], [1, 1, 0]);
  assert.notEqual(protocolOf(b, p).stage, 'delivered');
});
