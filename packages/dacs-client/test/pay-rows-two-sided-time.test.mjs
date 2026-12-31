await import('../../../test/wire/privateProfile.mjs');
// The payment time of a two-sided order at the purchase service. An ordinary order has no such time and keeps its texts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const { api, at, world } = await import('./helpers/two-sided-service.mjs');

const { AGREEMENT_CONTEXT_SOURCE } = await import('../src/dacs/agreement-context-consumer.mjs');
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');

const WINDOW = 900_000, MARGIN = 180_000, SHORTEST = 420_000;
const ENDED = 'The time to approve or to pay ran out before a payment was handed to your wallet. Prepare a new purchase if you still want it.';
const DISPLAY_ENDED = "The time for this purchase is over. First check its payment status and your wallet's history. Prepare a new purchase only if neither shows a payment for this one.";
const HANDED = 'The payment was handed to your wallet once. If the page got no answer, open it again to look for this payment. Do not pay again.';
const UNCERTAIN = 'The payment outcome is uncertain. This wallet stays locked for new purchases here until the payment is resolved. Check this purchase and your wallet. Do not pay again.';
const expired = { code: 'invalid_state', message: 'purchase is expired' };
const count = (w, table = 'write_coordinates') => w.db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
const events = w => w.ops.history(w.request.operationId);
const close = w => w.service.closeBeforePayment(w.request);

let tick;
test.beforeEach(t => {
  tick = 0;
  t.mock.method(performance, 'now', () => tick);
});

function fileWorld(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pay-rows-')), path = join(directory, 'store.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const w = world(t, path);
  // A second service with its own connection and clock knows only what was saved, as after a restart.
  // It opens before the order exists: the fixture has no journal for the start check of an open order.
  const next = world(t, path, { reopen: true });
  const again = time => {
    next.time = time;
    next.request = next.requestFor(w.request.operationId);
    return next;
  };
  return { w, again };
}

test('an unpaid two-sided order says its time is over before and after the approval, and saves the end once', async t => {
  for (const [status, end, reason] of [['approved', at + WINDOW, 'payment time over'], ['awaiting_approval', at + 1_800_000, 'approval window elapsed']]) {
    const w = world(t), row = w.seed(status);
    w.time = end - 1;
    assert.equal(w.status().operation.status, status);
    w.time = end;
    const saved = events(w);
    const display = w.service.status('owner', row.id, w.request.token, 'display');
    for (const view of [w.status(), w.portal()]) assert.equal(view.next, ENDED, status);
    assert.equal(display.next, DISPLAY_ENDED, status);
    assert.equal(w.status().operation.status, 'expired');
    assert.equal(w.get().status, status);
    assert.deepEqual(events(w), saved);
    for (let i = 0; i < 2; i++) assert.equal(w.service.portalOperation(row.id, w.request.token).status, 'expired');
    assert.deepEqual(events(w).slice(saved.length).map(e => [e.type, e.data.reason]), [['expired', reason]]);
    assert.equal(w.status().next, ENDED);
    assert.equal(api.purchaseNext(w.get()), ENDED);
  }
});

test('a handed-out two-sided payment is only looked up, also when the wallet error of one tab arrives first', async t => {
  const w = world(t);
  w.seed();
  assert.ok((await w.handout()).payload);
  for (const view of [w.status(), w.portal()]) assert.equal(view.next, HANDED);
  const second = await w.handout();
  assert.deepEqual([second.payload, second.refused, count(w)], [null, 'native_payment_already_issued', 1]);
  const { operation } = await w.service.reportWalletResult({ ...w.request, walletError: 'TEST stale tab', walletErrorCode: 'pay_time_over' });
  assert.equal(operation.status, 'payment_uncertain');
  for (const view of [w.status(), w.portal()]) assert.equal(view.next, UNCERTAIN);
  assert.deepEqual(await close(w), { closed: false });
  await assert.rejects(w.prepare(), { code: 'unresolved_payment' });
  assert.equal(count(w), 1);
});

test('an ordinary order keeps its texts and its handout without a payment time', async t => {
  const w = world(t, ':memory:', { single: true, released: true });
  w.seed();
  w.time = at + WINDOW;
  assert.equal(w.status().operation.status, 'approved');
  const handoff = await w.handout();
  assert.ok(handoff.payload);
  assert.equal(Object.hasOwn(handoff, 'payLeftMs'), false);
  for (const status of ['expired', 'payment_handoff', 'payment_uncertain']) {
    assert.equal(api.purchaseNext({ ...w.get(), status }), api.PURCHASE_STATUS_HELP[status]);
  }
  assert.equal((await w.handout()).refused, 'native_payment_already_issued');
});

test('the time starts when the signed approval arrives, and the same approval gives no new time', async t => {
  const w = world(t);
  w.seed('awaiting_approval');
  await w.issue();
  const challengeId = w.db.prepare('SELECT id FROM challenges').get().id, approval = { ...w.request, challengeId, signature: 'TEST' };
  w.time += 300_000;
  const handoff = await w.service.approve(approval);
  assert.ok(handoff.payload);
  assert.equal(handoff.payLeftMs, WINDOW);
  assert.equal(w.status().approval.approvedAt, new Date(at + 300_000).toISOString());
  await assert.rejects(w.service.approve(approval), { code: 'invalid_state' });
  assert.deepEqual([count(w, 'approvals'), count(w)], [1, 1]);
});

test('the last millisecond still hands out one payment with its time and fee ceiling, and the end hands out none', async t => {
  const last = world(t);
  last.seed();
  last.time = at + WINDOW - 1;
  const handoff = await last.handout();
  assert.ok(handoff.payload && handoff.paymentFeeCeilingOs);
  assert.equal(handoff.payLeftMs, 1);
  const over = world(t);
  over.seed();
  over.time = at + WINDOW;
  await assert.rejects(over.handout(), expired);
  assert.deepEqual([over.get().status, count(over)], ['expired', 0]);
  const during = world(t);
  during.seed();
  let reads = 0;
  during.verify = () => { if (++reads === 2) during.time = at + WINDOW; };
  const refused = await during.handout();
  assert.deepEqual([refused.payload, refused.refused, refused.operation.status, reads], [null, 'pay_time_over', 'expired', 2]);
  assert.match(refused.refusal, /by this request\. Check the purchase status/);
  assert.equal(count(during), 0);
});

test('a payment starts with seven minutes left, and the time to sign leaves out the time to a block', async t => {
  for (const left of [SHORTEST - 1, SHORTEST]) {
    const w = world(t);
    w.seed('approved', { end: at + left });
    const handoff = await w.handout();
    if (left === SHORTEST) assert.equal(handoff.payLeftMs, SHORTEST - MARGIN);
    else assert.deepEqual([handoff.payload, handoff.refused, w.get().status], [null, 'payment_time_too_short', 'approved']);
    assert.equal(count(w), Number(left === SHORTEST));
  }
});

test('a missing or unreadable approval time holds the order without a payment', async t => {
  for (const change of ['DELETE FROM approvals', "UPDATE approvals SET approved_at='unknown'"]) {
    const w = world(t);
    w.seed();
    w.db.exec(change);
    const handoff = await w.handout();
    assert.deepEqual([handoff.payload, handoff.refused, w.get().status, count(w)], [null, 'payment_state_unknown', 'approved', 0]);
    await assert.rejects(w.prepare(), { code: 'unpaid_purchase_account_limit' });
  }
});

test('a clock that is set back gives no more time, in one process or after a restart', async t => {
  const { w, again } = fileWorld(t);
  w.seed();
  assert.equal(w.status().operation.status, 'approved');
  w.time -= WINDOW;
  tick = WINDOW - 1;
  assert.equal(w.status().operation.status, 'approved');
  tick = WINDOW;
  await assert.rejects(w.handout(), expired);
  const later = again(at + 1);
  await assert.rejects(later.handout(), expired);
  assert.deepEqual([later.get().status, count(later)], ['expired', 0]);
});

test('after a restart with a clock behind the approval the order waits until the clock has caught up', async t => {
  const { w, again } = fileWorld(t);
  w.seed();
  const later = again(at - 60_000);
  assert.equal(later.status().operation.status, 'approved');
  const early = await later.handout();
  assert.deepEqual([early.payload, early.refused, later.get().status, count(later)], [null, 'payment_state_unknown', 'approved', 0]);
  later.time = at;
  const handoff = await later.handout();
  assert.ok(handoff.payload);
  assert.equal(handoff.payLeftMs, WINDOW);
  assert.equal(count(later), 1);
});

test('closing before a payment ends the order once and frees its places in the same step', async t => {
  for (const status of ['awaiting_approval', 'approved']) {
    const w = world(t), { transition } = w.ops;
    const stopping = api.createPurchaseService({ ...w.options, ops: { ...w.ops, transition: (...args) => { transition(...args); throw new Error('TEST stop'); } } });
    w.seed(status);
    const other = w.requestFor('pur_other').token;
    await assert.rejects(w.service.closeBeforePayment({ ...w.request, token: other }), { code: 'not_found' });
    w.proof = false;
    await assert.rejects(close(w), { code: 'unresolved_payment' });
    w.proof = true;
    // The write is rolled back, so the places stay taken.
    await assert.rejects(stopping.closeBeforePayment(w.request), /TEST stop/);
    assert.equal(w.get().status, status);
    await assert.rejects(w.prepare(), { code: 'unpaid_purchase_account_limit' });
    assert.deepEqual(await close(w), { closed: true });
    const saved = events(w);
    assert.deepEqual(await close(w), { closed: true });
    assert.deepEqual(events(w), saved);
    assert.equal(saved.at(-1).data.reason, 'closed by the buyer before any payment was handed out');
    assert.equal((await w.prepare()).created, true);
    assert.equal(count(w), 0);
  }
});

test('an order closed while its payment is prepared hands out none, and no other state is closed', async t => {
  const w = world(t);
  w.seed();
  let reads = 0;
  w.verify = async () => { if (++reads === 2) assert.deepEqual(await close(w), { closed: true }); };
  await assert.rejects(w.handout(), { code: 'invalid_state', message: 'purchase is cancelled' });
  assert.deepEqual([w.get().status, count(w), reads], ['cancelled', 0, 2]);
  const pending = world(t);
  pending.seed('agreement_pending');
  await assert.rejects(close(pending), { code: 'invalid_state' });
  assert.equal(pending.get().status, 'agreement_pending');
});

test('an unmeasured time to a block asks for no approval and hands out nothing', async t => {
  const w = world(t);
  const service = api.createPurchaseService({ ...w.options, paymentInclusionMarginMs: undefined });
  w.seed('awaiting_approval');
  const saved = events(w), short = { code: 'payment_margin_unmeasured' };
  await assert.rejects(service.issueApprovalChallenge(w.request), short);
  await assert.rejects(service.approve({ ...w.request, challengeId: 'TEST', signature: 'TEST' }), short);
  assert.deepEqual([events(w), count(w, 'challenges'), count(w, 'approvals'), count(w)], [saved, 0, 0, 0]);
});

test('the driver asks the wallet and the permit for nothing once the time is over', async t => {
  const { driveCompletedPublicPurchase } = await import('../src/drive-completed-public-purchase.mjs');
  for (const during of [true, false]) {
    const w = world(t), calls = [], sellerOrigin = 'https://seller.example.org';
    w.seed();
    w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.protocol.agreementContext', ?)").run(AGREEMENT_CONTEXT_SOURCE);
    const { terms } = w.get();
    let reads = 0;
    if (during) w.verify = () => { if (++reads === 2) w.time = at + WINDOW; };
    else w.time = at + WINDOW;
    const input = { sellerOrigin, accountId: 'owner', handoffTokenFor: () => w.request.token,
      purchaseService: { ...w.service, prepare: async () => ({ operation: w.get() }), protocolRecheck: () => assert.fail('asked for a seller check') },
      protocolPurchases: { agreementContextCapabilityAvailable: true, observeReportedPayment: assert.fail },
      listing: { ...terms.listing, seller: terms.seller.claim, endpoint: sellerOrigin, provenance: { source: 'TEST' } },
      chain: { network: terms.network, pinnedIdentity: terms.domain.chainIdentity },
      wallet: { getPublicAccount: () => ({ address: w.wallet }), request: () => calls.push('wallet') },
      authorizePaidSend: () => calls.push('permit') };
    await assert.rejects(driveCompletedPublicPurchase(input), during ? { code: 'pay_time_over' } : expired);
    assert.deepEqual([calls, w.get().status, count(w)], [[], 'expired', 0]);
  }
});

test('a payment whose result was lost is found from the saved records, once and without another handout', async t => {
  const w = world(t), txHash = 'f'.repeat(64), blockNumber = 7;
  w.seed();
  await w.handout();
  const { from, target, amountOs, expectedNonce, payload } = w.coordinates.get(w.request.operationId);
  const content = { type: 'native', from, from_ed25519_address: from, to: target, amount: amountOs, nonce: expectedNonce, timestamp: payload.content.timestamp,
    data: ['native', { nativeOperation: 'send', args: [target, amountOs] }] };
  const body = { hash: txHash, status: 'confirmed', blockNumber, content };
  w.chain.observeTransfer = () => withTransaction({ status: 'included', txHash, blockNumber, payer: from, payee: target, amountOs, nonce: expectedNonce, execution: 'executed' }, body);
  w.chain.getTransaction = () => body;
  w.chain.getAddressNonce = () => assert.fail('the lookup asked for a transaction number');
  w.issuedPayment = () => ({ status: 'issued', hash: txHash, signedTransaction: { hash: txHash, content } });
  // The signed-block rule starts above this payment's block, so the node's own readback decides.
  w.checks.finalResultFrom = blockNumber + 1;
  const look = token => w.service.protocolRecheck({ operationId: w.request.operationId, token, txHash: '1'.repeat(64) });
  await assert.rejects(look('T'.repeat(43)), { code: 'not_found' });
  for (let i = 0; i < 2; i++) {
    // Settled on the node's readback. The signed-block proof is still missing, and the answer says so.
    const { operation, verification } = await look(w.request.token);
    assert.deepEqual([operation.status, verification.outcome], ['settled_verified', 'not-proven']);
  }
  assert.equal(w.coordinates.get(w.request.operationId).reportedTxHash, txHash);
  assert.equal(events(w).filter(e => e.type === 'settled_verified').length, 1);
  assert.deepEqual([count(w), (await w.handout().catch(error => error)).code], [1, 'invalid_state']);
});
