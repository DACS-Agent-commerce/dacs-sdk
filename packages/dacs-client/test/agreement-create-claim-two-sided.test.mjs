import { contentHash } from '@kynesyslabs/dacs';
import { ordersForReview } from './helpers/order-review.mjs';
// A purchase's one claim on its Agreement CREATE, the release of a plan that can never be used, and the readback of a claimed CREATE
// after its purchase closed. The purchase store and the wallet journal are real SQLite files (helpers/agreement-create-world.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';

import { fork } from 'node:child_process';
import { once } from 'node:events';

import { agreementCreateWorldWithDomain as agreementCreateWorld } from './helpers/agreement-create-world.mjs';

const { walletLane } = await import('../src/wallet/wallet-lane.mjs');

const { PURCHASE_TERMINAL_STATUSES } = await import('../src/purchases.mjs');

const { agreementRequestHash } = await import('../src/index.mjs');

const CLAIMED = 'protocol_wallet_anchor_claimed', NOT_ISSUED = 'protocol_wallet_anchor_not_issued', READ_BACK = 'protocol_wallet_anchor_read_back', REFUSED = 'protocol_wallet_anchor_release_refused';
const spent = (w) => ({ questions: w.host.questions, requests: w.wallet.requests, broadcasts: w.node.broadcasts });
// What a purchase that never had its CREATE issued leaves: its status, its plan and its intent.
const unused = async (w, id) => { const plan = await w.planOf(id), { status, state: { protocol } } = w.row(id); return { status, stage: plan.stage, reason: plan.retirement?.reason, intent: protocol.walletAnchor, claimed: protocol.walletAnchorClaimed, claims: w.events(id, CLAIMED).length }; };
const RELEASED = { stage: 'denied-unsigned', reason: 'purchase-ended-before-handoff', intent: null, claimed: undefined, claims: 0 };
const walletLaneKey = (w) => `sr2/wallet/${JSON.stringify(['testnet', 'f'.repeat(64), w.buyer.address])}`;
// Another holder takes the wallet lane until the returned function is called.
const holdLane = (w) => new Promise((resolve) => { void w.journal.withWalletLock(walletLaneKey(w), () => new Promise((free) => resolve(free))); });
const closedWhile = (status) => (error) => error.code === 'invalid_state' && error.details.status === status;

// A later purchase asks its own question once, anchors once, and passes its payment offer and wallet guard once.
async function laterPurchaseReachesItsGuard(w, label) {
  const id = w.purchase(), before = spent(w);
  w.host.answer = () => true;
  await w.submit(id);
  assert.equal(w.row(id).state.protocol.stage, 'agreement-anchored', `${label}: ${JSON.stringify(w.row(id).state.protocol.attempts)}`);
  assert.deepEqual(await w.reachGuard(id), { offered: 'offered', guard: 'broadcast-accepted', issued: true }, label);
  assert.deepEqual(spent(w), { questions: before.questions + 1, requests: before.requests + 1, broadcasts: before.broadcasts + 1 }, label);
  return id;
}

for (const [name, close, status, why] of [
  ['a cancel', (w, id) => w.cancel(id), 'cancelled', 'the purchase is cancelled'],
  ['a saved expiry', (w, id) => { w.passWindow(id); w.ops.transition(id, 'agreement_pending', 'expired', { data: { reason: 'approval window elapsed' } }); }, 'expired', 'the purchase is expired'],
  ['a passed window that nothing has saved', (w, id) => w.passWindow(id), 'expired', 'the approval window has passed'],
  ['a window passed on the service clock alone', (w) => { w.clock.skewMs = 3_600_000; }, 'expired', 'the approval window has passed'],
]) {
  test(`${name} during the question makes a late yes issue nothing, and frees the wallet for the next purchase`, async (t) => {
    const w = agreementCreateWorld(t), first = w.purchase();
    w.host.answer = async () => { await close(w, first); return true; };
    await assert.rejects(w.submit(first), (error) => closedWhile(status)(error)
      && error.message === `the purchase was already ${status} when the approval arrived, so nothing was sent`);
    assert.deepEqual(spent(w), { questions: 1, requests: 0, broadcasts: 0 });
    assert.deepEqual(await unused(w, first), { status, ...RELEASED });
    assert.deepEqual(w.events(first, NOT_ISSUED).map(({ reason }) => reason), ['handoff-not-issued']);
    assert.equal(w.events(first, 'protocol_agreement').at(-1).reason, `anchor: wallet anchor: create-not-claimed: ${why}; the Agreement CREATE was not issued`);
    await laterPurchaseReachesItsGuard(w, name);
    assert.equal(w.row(first).status, status);
  });
}

const TOO_LATE = "too little time is left for the seller's commitment or the payment: cancel this purchase and prepare a new one";
for (const [name, change] of [
  ['less than eight minutes of the approval left', (w, id) => { w.clock.skewMs = Date.parse(w.row(id).expiresAt) - 480_000 + 1_000 - Date.now(); }],
  ['less than a minute of the seller session key left', (w, id) => { w.db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.sessionCommandCapability.expiresAt', ?) WHERE id = ?").run(Date.now() + 59_000, id); }],
]) {
  test(`${name} during the question makes a late yes issue nothing; the purchase stays open, and a cancel frees the wallet for the next one`, async (t) => {
    const w = agreementCreateWorld(t), first = w.purchase();
    w.host.answer = () => { change(w, first); return true; };
    await w.submit(first);
    assert.deepEqual(spent(w), { questions: 1, requests: 0, broadcasts: 0 });
    const { status, claimed, claims } = await unused(w, first);
    assert.deepEqual({ status, claimed, claims }, { status: 'agreement_pending', claimed: undefined, claims: 0 });
    assert.equal(w.row(first).state.protocol.attempts.at(-1).reason, `anchor: wallet anchor: create-not-claimed: ${TOO_LATE}; the Agreement CREATE was not issued`);
    // The next check drops the unused intent; the one after it sees that it is too late before it plans a CREATE, so the host is asked nothing.
    for (let check = 0; check < 2; check++) await w.submit(first);
    assert.deepEqual([spent(w), w.row(first).state.protocol.attempts.at(-1).reason], [{ questions: 1, requests: 0, broadcasts: 0 }, `anchor: ${TOO_LATE}; nothing was sent`]);
    await w.cancel(first);
    await laterPurchaseReachesItsGuard(w, name);
  });
}

// The first purchase is cancelled while its host decides, and the host stops, so its unsent plan and its intent both stay.
async function cancelledWithItsPlan(w) {
  const id = w.purchase();
  w.host.answer = async () => { await w.cancel(id); w.stop.on = true; return true; };
  await assert.rejects(w.submit(id), closedWhile('cancelled'));
  w.stop.on = false;
  w.host.answer = () => true;
  const { stage, intent } = await unused(w, id);
  assert.deepEqual([stage, intent !== null, w.events(id, NOT_ISSUED)], ['prepared', true, []]);
  return id;
}
// Counts the saves that end a plan.

async function restartCleanup(w, operationId, cut) {
  const child = fork(new URL('./helpers/agreement-create-child.mjs', import.meta.url));
  const exit = once(child, 'exit');
  const answer = () => Promise.race([once(child, 'message').then(([message]) => message), exit]);
  try {
    child.send({ directory: w.directory, journalId: w.journalId, operationId, buyerAddress: w.buyer.address, cut });
    assert.deepEqual(await answer(), { phase: 'ready' });
    child.send('free');
    assert.deepEqual(await answer(), cut ? [null, 'SIGKILL'] : { phase: 'done', kept: [], asked: 0 });
  } finally {
    if (child.connected) child.disconnect();
    await exit;
  }
}

test('an ended Agreement releases its prepared plan once across stops at each save', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  w.onPut = (_key, plan) => { if (plan.stage === 'handoff-issued') throw new Error('TEST stop before handoff'); };
  await w.submit(id);
  w.onPut = undefined;
  assert.deepEqual(await w.protocol.freeEndedPlans(), []);
  assert.equal((await w.planOf(id)).stage, 'prepared');
  await restartCleanup(w, id, 'cancel');
  assert.equal(w.row(id).status, 'cancelled');
  assert.deepEqual(w.events(id, NOT_ISSUED), []);
  await restartCleanup(w, id, 'intent');
  assert.equal(w.events(id, NOT_ISSUED).length, 1);
  assert.equal((await w.planOf(id)).stage, 'prepared');
  await restartCleanup(w, id, 'journal');
  assert.equal((await w.planOf(id)).stage, 'denied-unsigned');
  await restartCleanup(w, id);
  assert.equal(w.events(id, NOT_ISSUED).length, 1);
  assert.equal(w.wallet.requests, 0);
});

test('a refused journal write reports the held purchase until the next start', async t => {
  const w = agreementCreateWorld(t), id = await cancelledWithItsPlan(w);
  w.onPut = (_key, plan) => {
    if (plan.stage === 'denied-unsigned') throw Object.assign(new Error('TEST unavailable'), { code: 'journal-busy' });
  };
  assert.deepEqual(await w.protocol.freeEndedPlans(), [{ operationId: id, code: 'journal-busy' }]);
  assert.equal((await w.planOf(id)).stage, 'prepared');
  w.onPut = undefined;
  w.reopen();
  assert.deepEqual(await w.protocol.freeEndedPlans(), []);
  assert.equal((await w.planOf(id)).stage, 'denied-unsigned');
  assert.equal(w.events(id, NOT_ISSUED).length, 1);
});

test('only the prepared check plans of an ended order reach retirement under the purchase lock', async t => {
  const w = agreementCreateWorld(t), id = w.purchase(), jobId = w.row(id).terms.protocol.jobId;
  const plan = { stage: 'prepared', artifactKind: 'CompositeVerificationRecord', artifact: { jobId, overallDecision: 'pass' } };
  const plans = { pass: plan, fail: { ...plan, artifact: { jobId, overallDecision: 'fail' } } }, retired = [];
  for (const [name, saved] of Object.entries(plans)) await w.journal.put('TEST/' + name, saved);
  await w.journal.put('TEST/issued', { ...plan, stage: 'handoff-issued' });
  const free = () => w.protocol.freeEndedPlans(async (request, stillEnded) => {
    const name = request.plan.artifact.overallDecision;
    assert.deepEqual(request, { accountId: w.accountId, id, plan: plans[name] });
    assert.equal(w.locks.at(-1), 'plugin/agreement/' + id);
    assert.equal(stillEnded(), true);
    retired.push(name);
    await w.journal.put('TEST/' + name, { ...request.plan, stage: 'denied-unsigned' });
  });
  assert.deepEqual(await free(), []);
  assert.deepEqual(retired, []);
  await restartCleanup(w, id, 'cancel');
  w.reopen();
  assert.deepEqual(await free(), []);
  for (const name of ['pass', 'fail']) assert.equal((await w.journal.get('TEST/' + name)).stage, 'denied-unsigned');
  assert.equal((await w.journal.get('TEST/issued')).stage, 'handoff-issued');
  w.reopen();
  assert.deepEqual(await free(), []);
  assert.deepEqual(retired.toSorted(), ['fail', 'pass']);
});

for (const change of ['pass plan', 'purchase status', 'purchase job']) {
  test('retirement rechecks the ' + change + ' under the purchase lock', async t => {
    const w = agreementCreateWorld(t), id = w.purchase(), jobId = w.row(id).terms.protocol.jobId;
    const plan = { stage: 'prepared', artifactKind: 'CompositeVerificationRecord', artifact: { jobId, overallDecision: 'pass' } };
    await w.cancel(id);
    await w.journal.put('TEST/pass', plan);
    const retired = [];
    w.onLock = key => {
      if (key !== 'plugin/agreement/' + id) return;
      if (change === 'pass plan') {
        w.rows = rows => rows.map(([name, value]) => [name, name === 'TEST/pass' ? { ...value, nonce: 2 } : value]);
      } else if (change === 'purchase job') {
        w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.protocol.jobId', 'other') WHERE id = ?").run(id);
      } else {
        w.db.prepare("UPDATE operations SET status = 'agreement_pending' WHERE id = ?").run(id);
      }
    };
    assert.deepEqual(await w.protocol.freeEndedPlans(async ({ id }) => { retired.push(id); }), []);
    assert.equal(w.locks.at(-1), 'plugin/agreement/' + id);
    assert.deepEqual(retired, []);
  });
}

function restartSameRevision(w) {
  assert.throws(() => w.checkRestart(), { code: 'previous_purchase_open' });
  w.reopen(undefined, { sameRevision: true });
}

for (const codes of [[], ['invalid_state'], ['agreement_handoff_unproven'], ['invalid_state', 'agreement_handoff_issued']]) {
  test(`changed terms and automatic retirement after restart with ${codes.join(' and ') || 'no saved refusal'}`, async t => {
    const w = agreementCreateWorld(t), id = w.purchase();
    w.onPut = (_key, plan) => { if (plan.stage === 'handoff-issued') throw new Error('TEST stop before handoff'); };
    await w.submit(id);
    w.onPut = undefined;
    const plan = await w.planOf(id);
    w.ops.transition(id, 'agreement_pending', 'terms_changed');
    for (const code of codes) w.ops.transition(id, 'terms_changed', 'terms_changed', { event: REFUSED, data: { planId: plan.planId, code } });
    restartSameRevision(w);
    const next = w.purchase(), held = codes.some(code => code !== 'invalid_state');
    await w.submit(next);
    if (held) await w.submit(next);
    assert.deepEqual(w.events(id, REFUSED).map(row => row.code), codes);
    assert.equal(w.row(id).status, 'terms_changed');
    assert.equal((await w.planOf(id)).stage, held ? 'prepared' : 'denied-unsigned');
    assert.equal(w.events(id, NOT_ISSUED).length, held ? 0 : 1);
    assert.equal(w.node.broadcasts, held ? 0 : 1);
  });
}

test('the next purchase checks a changed-terms plan once and keeps a signed record held', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  w.host.answer = () => false;
  await w.submit(id);
  const plan = await w.planOf(id);
  w.ops.transition(id, 'agreement_pending', 'terms_changed', { event: REFUSED, data: { planId: plan.planId, code: 'invalid_state' } });
  await w.journal.put(walletLaneKey(w), { stage: 'broadcast-started', nonce: plan.nonce, approved: { logicalAddress: plan.logicalAddress } });
  restartSameRevision(w);
  const next = w.purchase();
  await w.submit(next);
  await w.submit(next);
  assert.deepEqual(w.events(id, REFUSED).map(row => row.code), ['invalid_state', 'agreement_signed_record_present']);
  assert.deepEqual(await w.planOf(id), plan);
  assert.equal(w.node.broadcasts, 0);
});

test('every terminal status holds an issued handoff during cleanup', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  w.onPut = key => { if (key === walletLaneKey(w)) throw new Error('TEST stop at handoff'); };
  await w.submit(id);
  w.onPut = undefined;
  const saved = await w.planOf(id);
  assert.equal(saved.stage, 'handoff-issued');
  const before = spent(w);
  for (const status of PURCHASE_TERMINAL_STATUSES) {
    w.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, id);
    // This matrix changes only the status. It supplies no payment, delivery or failed-payment proof.
    // Check an independent connection for every row and run cleanup for every status, including refused starts.
    if (['cancelled', 'expired', 'agreement_rejected'].includes(status)) {
      w.checkRestart();
      w.reopen();
    } else {
      assert.throws(() => w.checkRestart(), { code: 'previous_purchase_open' }, status);
      assert.deepEqual(await w.planOf(id), saved, status);
    }
    assert.deepEqual(await w.protocol.freeEndedPlans(), [], status);
    assert.deepEqual(await w.planOf(id), saved, status);
    assert.equal(w.row(id).status, status);
    assert.deepEqual(w.events(id, NOT_ISSUED), []);
  }
  assert.deepEqual(spent(w), before);
});

for (const status of ['cancelled', 'expired', 'agreement_rejected']) {
  test('only included CREATE readback frees the wallet and keeps the purchase ' + status, async t => {
    const w = agreementCreateWorld(t), id = w.purchase();
    w.wallet.outcome = 'lost';
    w.node.hidden = true;
    await w.submit(id);
    w.ops.transition(id, 'agreement_pending', status, { event: 'TEST-ended' });
    w.reopen();
    const before = spent(w);
    assert.deepEqual(await w.protocol.freeEndedPlans(), []);
    await w.recheck(id);
    assert.equal((await w.planOf(id)).stage, 'authorization-issued');
    assert.deepEqual(w.events(id, READ_BACK), []);
    w.node.hidden = false;
    assert.equal((await w.recheck(id)).status, status);
    assert.equal((await w.planOf(id)).stage, 'verified');
    assert.equal(w.events(id, READ_BACK).length, 1);
    assert.deepEqual(spent(w), before);
  });
}

test('payment evidence appearing while retirement waits for the wallet keeps the plan', async t => {
  const w = agreementCreateWorld(t), id = await cancelledWithItsPlan(w), before = spent(w);
  // The saved two-sided purchase needs proof that it is unpaid at both retirement checks.
  const { terms } = w.row(id);
  terms.protocol.partyCheck = 'two-sided';
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), contentHash(terms), id);
  const free = await holdLane(w);
  w.onLock = key => {
    if (key !== walletLaneKey(w)) return;
    w.onLock = undefined;
    paymentNumber(w, id, w.node.nonce);
    free();
  };
  try {
    await assert.rejects(w.retire(id), { code: 'unresolved_payment' });
    assert.equal(w.coordinates.get(id).expectedNonce, w.node.nonce + 1, 'payment appeared while waiting for the lane');
  } finally { free(); }
  assert.deepEqual([(await w.planOf(id)).stage, w.events(id, NOT_ISSUED), w.events(id, CLAIMED), spent(w)], ['prepared', [], [], before]);
});

function earlierOrder(w, status = 'settled_verified') {
  const id = w.purchase();
  w.ops.transition(id, 'agreement_pending', status);
  return id;
}

const refusesOrders = (promise, id, code = 'open_paid_order') => assert.rejects(promise, error => {
  assert.equal(error.code, code);
  assert.deepEqual(error.details.openPaidOrders.map(order => order.operationId), [id]);
  return true;
});

function paymentNumber(w, id, nonceFence) {
  w.coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'testnet', from: w.buyer.address,
    nonceFence, expectedNonce: nonceFence + 1, target: w.seller.address, amountOs: '1000000000', payload: {} });
}

function pendingPayment(w, nonceFence = 6) {
  const id = earlierOrder(w, 'payment_handoff');
  paymentNumber(w, id, nonceFence);
  return id;
}

test('a retained CREATE uses stage checks and readback with an unreadable order list', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  await w.submit(id);
  const saved = w.row(id).state.protocol, before = spent(w);
  assert.equal(saved.stage, 'agreement-anchored');
  assert.ok(saved.walletAnchor);
  const paid = earlierOrder(w);
  restartSameRevision(w);
  w.db.prepare("UPDATE operations SET state = '{' WHERE id = ?").run(paid);
  assert.throws(() => w.checkRestart(), { code: 'previous_purchase_open' });
  await assert.rejects(w.protocol.submitAgreement(w.row(id), { agreementSignature: saved.signatures.agreement }), { code: 'invalid_state' });
  await w.submit(id);
  assert.deepEqual(w.row(id).state.protocol.walletAnchor, saved.walletAnchor);
  assert.deepEqual(spent(w), before);
});

for (const read of ['matching', 'different', 'unreadable']) {
  test(`the wallet guard requires review of a cancelled payment with a ${read} account number`, async t => {
    const w = agreementCreateWorld(t), id = w.purchase();
    await w.submit(id);
    const before = spent(w), fence = w.node.nonce;
    const older = pendingPayment(w, fence);
    w.ops.transition(older, 'payment_handoff', 'cancelled', { data: { nonceFence: fence } });
    if (read === 'different') w.options.chain.getAddressNonce = () => fence + 1;
    if (read === 'unreadable') w.options.chain.getAddressNonce = () => { throw new Error('TEST-unreadable'); };
    await refusesOrders(w.reachGuard(id), older);
    assert.equal(w.row(id).state.protocol.nativePaymentLaneIssued, undefined);
    assert.equal(w.row(older).status, 'cancelled');
    assert.deepEqual(spent(w), before);
  });
}

test('a cancelled payment stays visible after Agreement readback', async t => {
  const w = agreementCreateWorld(t), id = w.purchase(), fence = w.node.nonce;
  const old = pendingPayment(w, fence);
  w.ops.transition(old, 'payment_handoff', 'cancelled', { data: { nonceFence: fence } });
  const request = { operationId: id, token: w.ops.handoffTokenFor(id), operationIds: [old] };
  await w.service.acknowledgePaidOrders(request, ordersForReview(w, id));
  await w.submit(id);
  restartSameRevision(w);
  const saved = w.row(id).state.protocol, receipt = saved.agreement.anchorReceipt;
  assert.equal(receipt.nonce, String(fence + 1));
  const review = () => w.service.acknowledgePaidOrders(request, ordersForReview(w, id));
  assert.equal((await review()).operation.state.acknowledgedPaidOrders[0].operationId, old);
  const before = spent(w);
  for (const change of [{ nonce: String(fence + 2) }, { writer: w.seller.claim }, { state: 'pending' }, { evidence: null }]) {
    const protocol = { ...saved, agreement: { ...saved.agreement, anchorReceipt: { ...receipt, ...change } } };
    w.ops.transition(id, 'agreement_pending', 'agreement_pending', { state: { protocol } });
    assert.equal((await review()).operation.state.acknowledgedPaidOrders[0].operationId, old);
  }
  assert.equal(w.row(old).status, 'cancelled');
  assert.deepEqual(spent(w), before);
});

test('the native offer and guard name the unresolved order before issuing a guard', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  await w.submit(id);
  const pending = pendingPayment(w), before = spent(w);
  await refusesOrders(w.reachGuard(id), pending, 'unresolved_payment');
  assert.equal(w.row(id).status, 'approved');
  w.handoff(id);
  const key = walletLane({ network: w.row(id).terms.network, chainIdentity: w.row(id).terms.domain.chainIdentity, address: w.buyer.address });
  await refusesOrders(w.protocol.readNativePaymentLane(w.row(id), key), pending, 'unresolved_payment');
  assert.equal(w.row(id).state.protocol.nativePaymentLaneIssued, undefined);
  assert.deepEqual(spent(w), before);
});

async function hookModes(t) {
  const { openDatabase } = await import('./helpers/purchase-integrity-database.mjs');
  const db = openDatabase(':memory:', { twoSided: true });
  t.after(() => db.close());
  return [{ passiveOnly: true }, { db, feeCeilingOs: '1000', chain: { getTransactionFees: async () => 1n } }];
}

test('the public factory checks the claim hook in passive and held compositions without calling it', async t => {
  const { createProtocolPurchases, createSqlitePurchaseStore } = await import('../src/index.mjs');
  const { offlineBinding } = await import('./helpers/approval-reader.mjs');
  const options = { store: createSqlitePurchaseStore(), admission: { binding: offlineBinding, currentLocal: () => ({}) } };
  let calls = 0;
  for (const mode of await hookModes(t)) {
    const build = onAgreementCreateClaimed => createProtocolPurchases({ ...options, ...mode, onAgreementCreateClaimed });
    for (const bad of [false, null, {}]) assert.throws(() => build(bad), { name: 'TypeError', message: /onAgreementCreateClaimed/ });
    const protocol = build(() => { calls += 1; });
    if (mode.passiveOnly) assert.equal(protocol.submitAgreement, undefined);
    else await assert.rejects(protocol.submitAgreement({}), { code: 'profile_not_admitted' });
  }
  assert.equal(calls, 0);
});

for (const committed of [false, true]) {
  test(`a restart ${committed ? 'after' : 'before'} the claim commit preserves the request and claim together`, async (t) => {
    let calls = 0, image;
    const w = agreementCreateWorld(t, { onAgreementCreateClaimed({ operationId, requestHash, request }) {
      calls += 1;
      w.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('request/' + operationId, JSON.stringify({ hash: requestHash, body: JSON.stringify(request) }));
      if (!committed && calls === 1) {
        image = w.image();
        throw new Error('TEST stop before commit');
      }
    } }), id = w.purchase();
    const requests = () => w.db.prepare('SELECT value FROM meta WHERE key = ?').all('request/' + id).map(row => JSON.parse(row.value));
    w.onPut = (_key, plan) => {
      if (plan.stage !== 'handoff-issued') return;
      image ??= w.image();
      throw new Error('TEST stop after commit');
    };
    await w.submit(id);
    assert.ok(image);
    w.reopen(image);
    assert.deepEqual([calls, w.wallet.requests, w.row(id).state.protocol.walletAnchorClaimed, w.events(id, CLAIMED).length, requests().length],
      [1, 0, committed ? true : undefined, Number(committed), Number(committed)]);
    if (!committed) {
      assert.ok(w.row(id).state.protocol.walletAnchor);
      await w.submit(id);
      assert.equal(w.row(id).state.protocol.walletAnchor, null);
      assert.deepEqual(w.events(id, NOT_ISSUED).map(event => event.reason), ['handoff-not-issued']);
    }
    await w.submit(id);
    await w.recheck(id);
    const [saved] = requests();
    assert.equal(saved.hash, agreementRequestHash(JSON.parse(saved.body).params[0]));
    assert.deepEqual(w.events(id, CLAIMED).map(event => event.requestHash), [saved.hash]);
    assert.deepEqual([calls, w.wallet.requests, (await w.planOf(id)).stage], [committed ? 1 : 2, 0, 'prepared']);
  });
}

test('the public factory requires an ordinary synchronous claim hook in passive and held compositions', async t => {
  const { createProtocolPurchases, createSqlitePurchaseStore } = await import('../src/index.mjs');
  const { offlineBinding } = await import('./helpers/approval-reader.mjs');
  const options = { store: createSqlitePurchaseStore(), admission: { binding: offlineBinding, currentLocal: () => ({}) } };
  for (const mode of await hookModes(t)) {
    for (const onAgreementCreateClaimed of [async () => {}, function* () {}, async function* () {}]) {
      assert.throws(() => createProtocolPurchases({ ...options, ...mode, onAgreementCreateClaimed }),
        { name: 'TypeError', message: /onAgreementCreateClaimed/ });
    }
  }
});
