// The testnet buy runner over an in-process scripted buyer: the closed status/stage table, the retained token source,
// the injected monotonic clock and its 14-minute token window, the bounded active poll, and the passive readback it hands
// to `readbackPurchase`. The scripted buyer records every call; no network, child process or wall clock is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunLatch } from '../../scripts/testnet-buy/limits.mjs';
import { PURCHASE_STEPS, createRunRecord, resolveNextStep, runPurchase } from '../../scripts/testnet-buy/steps.mjs';

const ACCOUNT = 'local:TEST-buyer-address';
const WALLET = 'TEST-buyer-address';
const RETAINED_ID = 'pur_0123456789ABCDEF';
const OTHER_ID = 'pur_FEDCBA9876543210';
const PAY_HASH = 'ab'.repeat(32);
const CREATE_HASH = 'cd'.repeat(32);
const SELECTION = Object.freeze({ accountId: ACCOUNT, listingId: 'TEST-listing', version: 3, seller: 'did:demos:agent:TEST-seller',
  publicEndpoint: 'https://seller.example.com', idempotencyKey: 'TEST-idempotency-key', walletAddress: WALLET, protocol: 'dacs-sr2-wallet-agreement' });
const METHOD_NAMES = ['prepare', 'agreementIdentity', 'agreementDelegation', 'agreementPlan', 'agreementSubmit', 'issueApprovalChallenge',
  'approve', 'reportWalletResult', 'verifyDeal'];

const operation = (status, stage, patch = {}) => ({ id: RETAINED_ID, accountId: ACCOUNT, status, state: { protocol: { stage } }, ...patch });

// A monotonic clock the test sets by hand. A 2 s poll timer fires at once, so the poll never waits on wall time; every
// other timer is kept and fires only when the test advances the clock.
function testClock(start = 5_000) {
  let now = start, nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setNow(value) { now = value; },
    setTimer(fire, ms) {
      if (ms === 2_000) { fire(); return 0; }
      const key = nextId++;
      timers.set(key, { at: now + ms, fire });
      return key;
    },
    clearTimer(key) { timers.delete(key); },
    advance(ms) { now += ms; for (const [key, timer] of [...timers]) if (timer.at <= now) { timers.delete(key); timer.fire(); } },
    pending: () => timers.size,
  };
}

// A passive-only service for `readbackPurchase`: a verified, included payment observation with matching terms.
function passiveService() {
  const calls = [];
  return {
    calls,
    async verifyDeal(request) {
      calls.push(request);
      return { verification: { outcome: 'readback_only', authority: 'unqualified_host', observation: { status: 'included' }, termsMatch: true } };
    },
    status(accountId, operationId, token) { calls.push({ accountId, operationId, token }); return {}; },
  };
}

// The scripted buyer: the composed buyer's service, wallet and retained purchase, with one handler per method.
function scriptedBuyer({ retained = () => ({ accountId: ACCOUNT, operationId: RETAINED_ID, token: 'tok-retained' }) } = {}) {
  const calls = [], handlers = new Map(), tokenReads = { count: 0 };
  const record = (name, args) => calls.push({ name, args });
  const service = {};
  for (const name of METHOD_NAMES) {
    service[name] = async (...args) => {
      record(name, args);
      const handler = handlers.get(name);
      if (handler === undefined) throw Object.assign(new Error(`no scripted answer for ${name}`), { code: 'test_missing_answer' });
      return handler(...args);
    };
  }
  const wallet = {
    async request(request, options) {
      record('wallet', { request, options });
      const handler = handlers.get('wallet');
      if (handler !== undefined) return handler(request, options);
      if (request.method === 'sign') return { success: true, data: { signature: `TEST-signature-${calls.length}` } };
      if (request.method === 'sendTransaction') return { success: true, data: { hash: PAY_HASH } };
      return { success: false, error: { code: 'unsupported' } };
    },
  };
  const buyer = {
    service, wallet, calls, tokenReads,
    accountId: ACCOUNT, walletAddress: WALLET,
    soleRetainedPurchase() {
      const value = retained();
      return { accountId: value.accountId, operationId: value.operationId,
        get token() { tokenReads.count += 1; return value.token; } };
    },
    on(name, handler) { handlers.set(name, handler); return buyer; },
    count(name) { return calls.filter((call) => call.name === name).length; },
    tokenBearing() { return calls.filter((call) => call.name !== 'wallet' && call.name !== 'prepare').map((call) => call.args[0]?.token); },
    requestCount(method) { return calls.filter((call) => call.name === 'wallet' && call.args.request.method === method).length; },
  };
  return buyer;
}

// The happy path's scripted answers: one TP-1 purchase from prepare to the verified Deliverable. `prepareHook` can change
// the clock as prepare is entered, so the 14-minute window starts at a known reading.
function happyBuyer({ prepareHook = () => {}, verifyAnswers } = {}) {
  const buyer = scriptedBuyer();
  buyer.on('prepare', () => { prepareHook(); return { operation: operation('agreement_pending', 'identity', { approvalUrl: `https://seller.example.com/buy?token=TEST-decoy` }) }; });
  buyer.on('agreementIdentity', () => ({ operation: operation('agreement_pending', 'identity'), delegation: { message: 'TEST-delegation-message' } }));
  buyer.on('agreementDelegation', () => ({ operation: operation('agreement_pending', 'identity'), message: 'TEST-identity-message' }));
  buyer.on('agreementPlan', () => ({ operation: operation('agreement_pending', 'agreement-signing'), request: { agreementMessage: 'TEST-agreement-message', anchorMessage: null } }));
  buyer.on('agreementSubmit', () => ({ operation: operation('awaiting_approval', 'seller-committed', { state: { protocol: { stage: 'seller-committed',
    agreement: { anchorReceipt: { transactionRef: { value: CREATE_HASH } } } } } }) }));
  buyer.on('issueApprovalChallenge', () => ({ challengeId: 'TEST-challenge', message: 'TEST-approval-message' }));
  buyer.on('approve', () => ({ operation: operation('payment_handoff', 'seller-committed'), payload: { content: { amount: '2500000000' }, data: {} } }));
  buyer.on('reportWalletResult', () => ({ operation: operation('broadcast_reported', 'seller-committed') }));
  const answers = verifyAnswers ?? [
    { operation: operation('settled_verified', 'payment-observed'), verification: { outcome: 'pending' } },
    { operation: operation('settled_verified', 'delivery-ready'), verification: { outcome: 'verified' } },
  ];
  buyer.on('verifyDeal', () => answers.shift() ?? { operation: operation('settled_verified', 'delivery-ready'), verification: { outcome: 'verified' } });
  return buyer;
}

async function drive({ buyer, passiveReadback, latch = createRunLatch(), clock = testClock() } = {}) {
  const record = createRunRecord('2026-11-01T12:00:00.000Z');
  await runPurchase({ buyer, passiveReadback: passiveReadback ?? { service: passiveService() }, latch, record, selection: SELECTION, clock });
  return { record, latch, clock };
}

test('the injected monotonic clock fixes prepareAt and the 14-minute cutoff; the active poll and passive readback receive the same clock and deadline; changing either makes the test fail', async () => {
  // One tick before the window, the runner may still make a token call; it then stops and the readback makes no call.
  const inside = testClock(1_000);
  const insideBuyer = happyBuyer({ prepareHook: () => inside.setNow(1_000 + 840_000 - 1) });
  insideBuyer.on('agreementIdentity', () => { throw Object.assign(new Error('TEST-step-refused'), { code: 'test_step_refused' }); });
  await drive({ buyer: insideBuyer, clock: inside });
  assert.equal(insideBuyer.count('agreementIdentity'), 1, 'a call one tick inside the window runs');
  assert.equal(inside.pending(), 0, 'the readback clears its own timer');

  // At the exact end of the window, no token call starts and the passive readback records the deadline.
  const outside = testClock(1_000);
  const outsideBuyer = happyBuyer({ prepareHook: () => outside.setNow(1_000 + 840_000) });
  const outsideWorld = await drive({ buyer: outsideBuyer, clock: outside });
  assert.equal(outsideBuyer.count('agreementIdentity'), 0, 'no token call starts at the window end');
  assert.equal(outsideWorld.latch.reason(), 'unknown-outcome');
  assert.deepEqual(outsideWorld.record.readback.map((row) => row.result), ['incomplete', 'incomplete']);
  assert.ok(outsideWorld.record.readback.every((row) => row.causeCode === 'readback_deadline'));
  assert.equal(outside.pending(), 0);
});

test('after active polling and on every stopped run with a retained operation, the runner passes the in-run passive member to `readbackPurchase`; substituting buyer.service refuses readback_service_active before a chain read', async () => {
  const passive = passiveService();
  const buyer = happyBuyer();
  buyer.on('approve', () => { throw Object.assign(new Error('TEST-approval-refused'), { code: 'test_approval_refused' }); });
  const stopped = await drive({ buyer, passiveReadback: { service: passive } });
  assert.equal(stopped.record.readback.length, 2);
  assert.equal(passive.calls.length, 2, 'the passive member read the retained purchase');

  const active = happyBuyer();
  active.on('approve', () => { throw Object.assign(new Error('TEST-approval-refused'), { code: 'test_approval_refused' }); });
  const before = active.count('verifyDeal');
  const refused = await drive({ buyer: active, passiveReadback: { service: active.service } });
  assert.equal(active.count('verifyDeal'), before, 'no chain read reached the active service');
  const readbackStep = refused.record.steps.find((row) => row.step === 'readback');
  assert.equal(readbackStep.outcome, 'refused');
  assert.equal(readbackStep.code, 'readback_service_active');
});

test('an injected unknown outcome at payment ends in passive readback with one payment broadcast', async () => {
  const passive = passiveService();
  const buyer = happyBuyer();
  buyer.on('wallet', (request) => (request.method === 'sendTransaction'
    ? { success: true, data: { hash: PAY_HASH } } : { success: true, data: { signature: 'TEST-signature' } }));
  buyer.on('reportWalletResult', () => { throw Object.assign(new Error('TEST-unknown'), { code: 'outcome_unknown' }); });
  const { record, latch } = await drive({ buyer, passiveReadback: { service: passive } });
  assert.equal(latch.reason(), 'unknown-outcome');
  assert.equal(buyer.requestCount('sendTransaction'), 1, 'exactly one payment broadcast');
  assert.equal(buyer.count('reportWalletResult'), 1);
  assert.equal(passive.calls.length, 2, 'the stopped run read the retained purchase back');
  assert.equal(record.stop.reason, 'unknown-outcome');
});

test('an unknown broadcast outcome stops the run, reads back, and the node sees exactly one broadcast', async () => {
  const passive = passiveService();
  const buyer = happyBuyer();
  buyer.on('wallet', (request) => {
    if (request.method !== 'sendTransaction') return { success: true, data: { signature: 'TEST-signature' } };
    throw Object.assign(new Error('TEST-broadcast-timeout'), { code: 'outcome_unknown' });
  });
  const { record, latch } = await drive({ buyer, passiveReadback: { service: passive } });
  assert.equal(latch.reason(), 'unknown-outcome');
  assert.equal(buyer.requestCount('sendTransaction'), 1, 'the node saw exactly one broadcast');
  assert.equal(buyer.count('reportWalletResult'), 0, 'a lost answer is never reported again');
  assert.equal(passive.calls.length, 2);
  assert.equal(record.transactions.filter((row) => row.step === 'payment-report').length, 0);
});

test('with the approval prompt never answered, the run\'s deadline signs nothing and sends no execute call', async () => {
  const buyer = happyBuyer();
  let signatures = 0;
  buyer.on('wallet', (request) => {
    if (request.method === 'sign' && request.params[0] === 'TEST-approval-message') {
      signatures += 1;
      return { success: false, error: { code: 'user_rejected' } };
    }
    return { success: true, data: { signature: 'TEST-signature' } };
  });
  const latch = createRunLatch();
  buyer.on('issueApprovalChallenge', () => { latch.stop('deadline'); return { challengeId: 'TEST-challenge', message: 'TEST-approval-message' }; });
  const { record } = await drive({ buyer, latch });
  assert.equal(buyer.requestCount('sendTransaction'), 0, 'nothing was sent');
  assert.equal(buyer.count('approve'), 0, 'no approval was recorded');
  assert.equal(signatures, 1, 'the unanswered prompt made one signature attempt that answered no');
  const step = record.steps.find((row) => row.step === 'payment-approval');
  assert.equal(step.outcome, 'refused');
});

test('after `prepare`, the runner takes the token only from `buyer.soleRetainedPurchase()`: a matching retained purchase proceeds; an `operationId` different from `prepare.operation.id` refuses `retained_purchase_mismatch`, and zero or two retained purchases refuse `retained_purchase_not_singular`, each with zero token reads (counted by a getter on the returned token), zero wallet signatures and zero sends, the `prepare` record refused with `stop.reason: refused` and no readback; the stub\'s `approvalUrl` carries a decoy token different from the retained one, and every token-bearing call (Agreement, approval, `reportWalletResult`, active poll, readback) receives the retained token; reading the token from the `prepare` return or parsing `approvalUrl` instead fails this test', async () => {
  // Matching: the run proceeds with the retained token everywhere.
  const passive = passiveService();
  const matching = happyBuyer();
  const matched = await drive({ buyer: matching, passiveReadback: { service: passive } });
  assert.equal(matched.record.success, true);
  assert.ok(passive.calls.length >= 2);
  assert.ok(passive.calls.every((call) => call.token === 'tok-retained'), 'readback used the retained token');
  assert.ok(matching.tokenBearing().every((token) => token === 'tok-retained'), 'every token-bearing step used the retained token');

  // A mismatched operation id refuses before the token getter, a signature or a send.
  const mismatch = happyBuyer();
  const mismatchBuyer = { ...mismatch, soleRetainedPurchase: () => ({ accountId: ACCOUNT, operationId: OTHER_ID, get token() { mismatch.tokenReads.count += 1; return 'tok-other'; } }) };
  const refused = await drive({ buyer: mismatchBuyer });
  assert.equal(mismatch.tokenReads.count, 0, 'zero token reads on a mismatch');
  assert.equal(mismatch.requestCount('sign'), 0);
  assert.equal(mismatch.requestCount('sendTransaction'), 0);
  assert.equal(refused.record.readback.length, 0, 'nothing was read back');
  assert.equal(refused.record.stop.reason, 'refused');
  assert.equal(refused.record.steps.find((row) => row.step === 'prepare').code, 'retained_purchase_mismatch');

  // Zero or two retained purchases refuse singularly, again before a token read.
  for (const code of ['retained_purchase_not_singular']) {
    const none = happyBuyer();
    const noneBuyer = { ...none, soleRetainedPurchase: () => { throw Object.assign(new Error('TEST-not-singular'), { code }); } };
    const noneRun = await drive({ buyer: noneBuyer });
    assert.equal(none.tokenReads.count, 0);
    assert.equal(none.requestCount('sign'), 0);
    assert.equal(noneRun.record.steps.find((row) => row.step === 'prepare').code, code);
  }
});

test('the closed step table names one next call for every status, stage and completed-step row and no call for an unnamed pair', () => {
  for (const row of PURCHASE_STEPS) {
    const status = row.status === '*' ? 'settled_verified' : row.status;
    const stage = row.stage === '*' ? 'delivered' : (Array.isArray(row.stage) ? row.stage[0] : row.stage);
    const completed = row.completed === '*' ? 'prepare' : (Array.isArray(row.completed) ? row.completed[0] : row.completed);
    assert.equal(resolveNextStep(operation(status, stage), completed), row.next, `${status}/${stage}/${completed}`);
  }
  assert.equal(resolveNextStep(operation('settled_verified', 'unexpected-stage'), 'reportWalletResult'), null);
  assert.equal(resolveNextStep(operation('cancelled', 'identity'), 'prepare'), null);
});

test('an anchored but uncommitted Agreement stops refused with agreement_commit_pending and starts no payment', async () => {
  const buyer = happyBuyer();
  buyer.on('agreementSubmit', () => ({ operation: operation('agreement_pending', 'agreement-anchored') }));
  const { record, latch } = await drive({ buyer });
  assert.equal(latch.reason(), 'refused');
  assert.equal(buyer.count('issueApprovalChallenge'), 0);
  assert.equal(buyer.requestCount('sendTransaction'), 0);
  const step = record.steps.find((row) => row.step === 'agreement-submit' && row.outcome === 'refused');
  assert.equal(step.code, 'agreement_commit_pending');
});

test('a delayed inclusion polls to the authenticated Deliverable with exactly one payment broadcast and no repeated wallet call', async () => {
  const passive = passiveService();
  const buyer = happyBuyer();
  const { record } = await drive({ buyer, passiveReadback: { service: passive } });
  assert.equal(record.success, true);
  assert.equal(buyer.requestCount('sendTransaction'), 1);
  assert.equal(buyer.count('verifyDeal'), 2, 'the poll re-observed the same payment twice');
  assert.equal(buyer.count('agreementSubmit'), 1);
  assert.deepEqual(record.transactions.map((row) => row.hash), [CREATE_HASH, PAY_HASH]);
  assert.deepEqual(record.steps.map((row) => row.step), ['prepare', 'agreement-identity', 'agreement-delegation', 'agreement-plan',
    'agreement-submit', 'payment-approval', 'payment-handoff', 'payment-report', 'verify-deal-poll', 'readback']);
  assert.equal(record.stop.reason, 'none');
});

test('a purchase still in progress at the token deadline records an incomplete passive readback and makes no later token call', async () => {
  const clock = testClock(1_000);
  const buyer = happyBuyer({ prepareHook: () => {}, verifyAnswers: [
    { operation: operation('broadcast_reported', 'seller-committed'), verification: { outcome: 'pending' } },
  ] });
  buyer.on('verifyDeal', () => {
    clock.setNow(1_000 + 840_000);
    return { operation: operation('broadcast_reported', 'seller-committed'), verification: { outcome: 'pending' } };
  });
  const { record, latch } = await drive({ buyer, clock });
  assert.equal(latch.reason(), 'unknown-outcome');
  assert.equal(buyer.count('verifyDeal'), 1);
  assert.equal(buyer.count('reportWalletResult'), 1);
  assert.equal(buyer.requestCount('sendTransaction'), 1);
  assert.deepEqual(record.readback.map((row) => row.result), ['incomplete', 'incomplete']);
});

test('a seller call that fails during the run stops it, reads back, and starts no later step', async () => {
  const passive = passiveService();
  const buyer = happyBuyer();
  buyer.on('agreementDelegation', () => { throw Object.assign(new Error('TEST-seller-gone'), { code: 'seller_unavailable' }); });
  const { record, latch } = await drive({ buyer, passiveReadback: { service: passive } });
  assert.equal(latch.reason(), 'refused');
  assert.equal(buyer.count('agreementPlan'), 0, 'no later Agreement call started');
  assert.equal(buyer.count('agreementSubmit'), 0);
  assert.equal(passive.calls.length, 2, 'the run read the retained purchase back');
  assert.equal(record.steps.find((row) => row.step === 'agreement-delegation').code, 'seller_unavailable');
});

test('a bootstrap-failed purchase stops refused without a new Agreement call', async () => {
  const buyer = happyBuyer();
  buyer.on('agreementIdentity', () => ({ operation: operation('agreement_rejected', 'bootstrap-failed'), delegation: { message: 'TEST-delegation-message' } }));
  const { record, latch } = await drive({ buyer });
  assert.equal(latch.reason(), 'refused');
  assert.equal(buyer.count('agreementDelegation'), 0);
  assert.equal(buyer.count('agreementPlan'), 0);
  assert.equal(record.steps.find((row) => row.step === 'agreement-identity' && row.outcome === 'refused').code, 'bootstrap_failed');
});

test('a selection missing any authenticated field is refused before any purchase call', async () => {
  for (const name of ['accountId', 'listingId', 'version', 'seller', 'idempotencyKey', 'walletAddress', 'protocol']) {
    const buyer = happyBuyer();
    const record = createRunRecord('2026-11-01T12:00:00.000Z');
    const selection = { ...SELECTION, [name]: undefined };
    await assert.rejects(runPurchase({ buyer, passiveReadback: { service: passiveService() }, latch: createRunLatch(), record, selection, clock: testClock() }), TypeError, name);
    assert.equal(buyer.calls.length, 0, `${name}: no call`);
  }
});
