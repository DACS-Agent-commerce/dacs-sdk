import { driveTwoSidedVetStep } from '../../scripts/testnet-buy/steps.mjs';
// The testnet buy runner over an in-process scripted buyer: the closed status/stage table, the retained token source,
// the injected monotonic clock and its 14-minute token window, the bounded active poll, and the passive readback it hands
// to `readbackPurchase`. The scripted buyer records every call; no network, child process or wall clock is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { writeResultRecord } from '../../scripts/testnet-buy/result-record.mjs';
import { soleRetainedPurchase } from '../../scripts/testnet-buy/buyer.mjs';
import { armRunDeadline, createRunLatch } from '../../scripts/testnet-buy/limits.mjs';
import { COMMIT_WAIT_DEADLINE_MS, COMMIT_WAIT_INTERVAL_MS, COMMIT_WAIT_MAX_ATTEMPTS, createRunRecord, resolveNextStep, runPurchase } from '../../scripts/testnet-buy/steps.mjs';
import { scriptedClock } from './paid-world.mjs';

const ACCOUNT = 'local:TEST-buyer-address';
const WALLET = 'TEST-buyer-address';
const RETAINED_ID = 'pur_0123456789ABCDEF';
const OTHER_ID = 'pur_FEDCBA9876543210';
const PAY_HASH = 'ab'.repeat(32);
const CREATE_HASH = 'cd'.repeat(32);
const SELECTION = Object.freeze({ accountId: ACCOUNT, listingId: 'TEST-listing', version: 3, seller: 'did:demos:agent:TEST-seller',
  publicEndpoint: 'https://seller.example.com', idempotencyKey: 'TEST-idempotency-key', walletAddress: WALLET, protocol: 'dacs-sr2-wallet-agreement' });
const METHOD_NAMES = ['prepare', 'agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept',
  'agreementContextAccept', 'agreementPlan', 'agreementSubmit', 'issueApprovalChallenge', 'approve', 'nativePaymentLane', 'reportWalletResult', 'verifyDeal'];

const operation = (status, stage, patch = {}) => ({ id: RETAINED_ID, accountId: ACCOUNT, status,
  terms: { network: 'testnet', domain: { chainIdentity: 'TEST-chain' }, buyer: { wallet: WALLET }, price: { amountOs: '2500000000' } },
  state: { protocol: { stage } }, ...patch });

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
      if (ms === COMMIT_WAIT_INTERVAL_MS) { now += ms; fire(); return 0; }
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
  for (const name of [...METHOD_NAMES, 'protocolRecheck', 'vetStep']) {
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

// The happy path's scripted answers: one delegated TP-1 purchase from prepare to the verified Deliverable. As the client does,
// identity refuses `invalid_state` until the begin exchange is accepted, and the plan refuses until the seller context is
// accepted or when its signature is not the identity accept's presentation. `prepareHook` can change the clock as prepare is
// entered, so the 14-minute window starts at a known reading.
function happyBuyer({ prepareHook = () => {}, verifyAnswers, partyCheck } = {}) {
  const buyer = scriptedBuyer();
  const invalidState = (message) => Object.assign(new Error(message), { code: 'invalid_state' });
  const session = { begun: false, presentationSignature: null, contextAccepted: false };
  buyer.on('prepare', () => { prepareHook(); return { operation: operation('agreement_pending', 'identity'), approvalUrl: 'https://seller.example.com/buy?token=TEST-decoy' }; });
  buyer.on('agreementBeginRequest', () => ({ operation: operation('agreement_pending', 'identity'), message: 'TEST-begin-message' }));
  buyer.on('agreementBeginAccept', () => { session.begun = true; return { operation: operation('agreement_pending', 'identity'), claim: 'did:demos:agent:TEST-session' }; });
  buyer.on('agreementIdentity', () => {
    if (!session.begun) throw invalidState('complete the begin exchange first');
    return { operation: operation('agreement_pending', 'identity'), delegation: { message: 'TEST-delegation-message' } };
  });
  buyer.on('agreementDelegation', () => ({ operation: operation('agreement_pending', 'identity'), message: 'TEST-identity-message' }));
  buyer.on('agreementIdentityAccept', ({ presentationSignature }) => {
    session.presentationSignature = presentationSignature;
    return { operation: operation('agreement_pending', 'identity') };
  });
  buyer.on('agreementContextAccept', () => {
    session.contextAccepted = true;
    const accepted = operation('agreement_pending', 'identity');
    if (partyCheck) accepted.terms.protocol = { partyCheck };
    return { operation: accepted };
  });
  buyer.on('agreementPlan', ({ signature }) => {
    if (!session.contextAccepted) throw invalidState('accept the seller context first');
    if (signature !== session.presentationSignature) throw invalidState('the plan presentation is not the accepted one');
    return { operation: operation('agreement_pending', 'agreement-signing'), request: { agreementMessage: 'TEST-agreement-message', anchorMessage: null } };
  });
  buyer.on('agreementSubmit', () => ({ operation: operation('awaiting_approval', 'seller-committed', { state: { protocol: { stage: 'seller-committed',
    agreement: { anchorReceipt: { transactionRef: { value: CREATE_HASH } } } } } }) }));
  buyer.on('protocolRecheck', () => ({ operation: operation('agreement_pending', 'agreement-anchored') }));
  buyer.on('issueApprovalChallenge', () => ({ challengeId: 'TEST-challenge', message: 'TEST-approval-message' }));
  buyer.on('approve', () => ({ operation: operation('payment_handoff', 'seller-committed'), payload: { content: { amount: '2500000000' }, data: {} } }));
  buyer.on('nativePaymentLane', () => ({ record: { stage: 'broadcast-accepted', hash: CREATE_HASH, nonce: 1 } }));
  buyer.on('reportWalletResult', () => ({ operation: operation('broadcast_reported', 'seller-committed') }));
  const answers = verifyAnswers ?? [
    { operation: operation('settled_verified', 'payment-observed'), verification: { outcome: 'pending' } },
    { operation: operation('settled_verified', 'delivery-ready'), verification: { outcome: 'verified' } },
  ];
  buyer.on('verifyDeal', () => answers.shift() ?? { operation: operation('settled_verified', 'delivery-ready'), verification: { outcome: 'verified' } });
  return buyer;
}

async function drive({ buyer, passiveReadback, latch = createRunLatch(), clock = testClock(), onHeld } = {}) {
  const record = createRunRecord('2026-11-01T12:00:00.000Z');
  await runPurchase({ buyer, passiveReadback: passiveReadback ?? { service: passiveService() }, latch, record, selection: SELECTION, clock, onHeld });
  return { record, latch, clock };
}

test('the injected monotonic clock fixes prepareAt and the 14-minute cutoff; the active poll and passive readback receive the same clock and deadline; changing either makes the test fail', async () => {
  // One tick before the window, the runner may still make a token call; it then stops and the readback makes no call.
  const inside = testClock(1_000);
  const insideBuyer = happyBuyer({ prepareHook: () => inside.setNow(1_000 + 840_000 - 1) });
  insideBuyer.on('agreementBeginRequest', () => { throw Object.assign(new Error('TEST-step-refused'), { code: 'test_step_refused' }); });
  await drive({ buyer: insideBuyer, clock: inside });
  assert.equal(insideBuyer.count('agreementBeginRequest'), 1, 'a call one tick inside the window runs');
  assert.equal(inside.pending(), 0, 'the readback clears its own timer');

  // At the exact end of the window, no token call starts and the passive readback records the deadline.
  const outside = testClock(1_000);
  const outsideBuyer = happyBuyer({ prepareHook: () => outside.setNow(1_000 + 840_000) });
  const outsideWorld = await drive({ buyer: outsideBuyer, clock: outside });
  assert.equal(outsideBuyer.count('agreementBeginRequest'), 0, 'no token call starts at the window end');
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

test('the retained purchase registers its wallet lane before the only payment request and report', async () => {
  const buyer = happyBuyer();
  const { record } = await drive({ buyer });
  assert.equal(record.success, true);
  const payment = buyer.calls.slice(buyer.calls.findIndex(call => call.name === 'approve'));
  assert.deepEqual(payment.slice(0, 4).map(call => call.name), ['approve', 'nativePaymentLane', 'wallet', 'reportWalletResult']);
  assert.deepEqual(payment[1].args, [{ operationId: RETAINED_ID, token: 'tok-retained', key: JSON.stringify(['testnet', 'TEST-chain', WALLET]) }]);
  assert.equal(payment[2].args.request.method, 'sendTransaction');
  assert.equal(buyer.count('nativePaymentLane'), 1);
  assert.equal(buyer.requestCount('sendTransaction'), 1);
  assert.equal(buyer.count('reportWalletResult'), 1);
});

test('registration refusal stops the handoff before the wallet', async () => {
  const buyer = happyBuyer();
  buyer.on('nativePaymentLane', async () => { throw Object.assign(new Error('TEST held'), { code: 'native_payment_lane_held' }); });
  const { record } = await drive({ buyer });
  assert.equal(record.success, false);
  assert.equal(record.steps.find(row => row.step === 'payment-handoff').code, 'native_payment_lane_held');
  assert.equal(buyer.count('nativePaymentLane'), 1);
  assert.equal(buyer.requestCount('sendTransaction'), 0);
  assert.equal(buyer.count('reportWalletResult'), 0);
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
  assert.equal(signatures, 0, 'a stopped run never opens another signature prompt');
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

  // Construct zero and two rows independently; neither exposes a retained token.
  for (const count of [0, 2]) {
    const none = happyBuyer();
    const rows = Array.from({ length: count }, (_, index) => ({ account_id: ACCOUNT, id: index ? OTHER_ID : RETAINED_ID }));
    const db = { prepare: () => ({ all: () => rows }) };
    const ops = { handoffTokenFor: () => { none.tokenReads.count += 1; return 'tok-other'; } };
    const noneBuyer = { ...none, soleRetainedPurchase: () => soleRetainedPurchase({ db, ops }) };
    const noneRun = await drive({ buyer: noneBuyer });
    assert.equal(rows.length, count);
    assert.equal(none.tokenReads.count, 0, `${count} rows: no token read`);
    assert.equal(none.requestCount('sign'), 0);
    assert.equal(none.requestCount('sendTransaction'), 0);
    assert.equal(noneRun.record.steps.find((row) => row.step === 'prepare').code, 'retained_purchase_not_singular');
    assert.equal(noneRun.record.stop.reason, 'refused');
    assert.deepEqual(noneRun.record.readback, []);
  }
});

test('the closed step table names one next call for every status, stage and completed-step row and no call for an unnamed pair', () => {
  const rows = [
    ['agreement_pending', ['identity'], ['prepare'], 'agreementBeginRequest'],
    ['agreement_pending', ['identity'], ['agreementBeginRequest'], 'agreementBeginAccept'],
    ['agreement_pending', ['identity'], ['agreementBeginAccept'], 'agreementIdentity'],
    ['agreement_pending', ['identity'], ['agreementIdentity'], 'agreementDelegation'],
    ['agreement_pending', ['identity'], ['agreementDelegation'], 'agreementIdentityAccept'],
    ['agreement_pending', ['identity'], ['agreementIdentityAccept'], 'agreementContextAccept'],
    ['agreement_pending', ['identity'], ['agreementContextAccept'], 'agreementPlan'],
    ['agreement_pending', ['agreement-signing'], ['agreementPlan'], 'agreementSubmit'],
    ['agreement_pending', ['agreement-signing', 'agreement-anchored'], ['agreementSubmit'], 'agreementCommitPending'],
    ['awaiting_approval', ['seller-committed'], ['agreementSubmit'], 'approval'],
    ['payment_handoff', ['seller-committed'], ['approve'], 'paymentHandoff'],
    ['broadcast_reported', ['seller-committed', 'payment-observed'], ['reportWalletResult', 'verify-deal-poll'], 'poll'],
    ['settled_verified', ['seller-committed', 'payment-observed', 'payment-evidenced', 'native-payment-evidence-held'], ['reportWalletResult', 'verify-deal-poll'], 'poll'],
    ['settled_verified', ['delivery-ready', 'delivered'], ['reportWalletResult', 'verify-deal-poll'], 'success'],
    ['agreement_rejected', ['bootstrap-failed'], ['prepare', 'agreementIdentity', 'agreementSubmit'], 'bootstrapFailed'],
  ];
  for (const [status, stages, completedSteps, next] of rows) {
    for (const stage of stages) for (const completed of completedSteps) {
      assert.equal(resolveNextStep(operation(status, stage), completed), next, `${status}/${stage}/${completed}`);
    }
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
  assert.deepEqual(record.steps.map((row) => row.step), ['prepare', 'agreement-begin-request', 'agreement-begin-accept', 'agreement-identity',
    'agreement-delegation', 'agreement-identity-accept', 'agreement-context-accept', 'agreement-plan', 'agreement-submit', 'payment-approval',
    'payment-handoff', 'payment-report', 'verify-deal-poll', 'readback']);
  assert.equal(record.stop.reason, 'none');
});

test('a delegated purchase runs the begin request and accept, identity, delegation, identity accept, context accept and plan in that order, signs each wallet message once and gives the plan the identity signature', async () => {
  const buyer = happyBuyer();
  const { record } = await drive({ buyer });
  const order = buyer.calls.filter((call) => call.name !== 'wallet').map((call) => call.name);
  assert.deepEqual(order.slice(0, 9), ['prepare', 'agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation',
    'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan', 'agreementSubmit']);
  const signs = buyer.calls.filter((call) => call.name === 'wallet' && call.args.request.method === 'sign');
  assert.deepEqual(signs.slice(0, 4).map((call) => call.args.request.params[0]),
    ['TEST-begin-message', 'TEST-delegation-message', 'TEST-identity-message', 'TEST-agreement-message']);
  const argsOf = (name) => buyer.calls.find((call) => call.name === name).args[0];
  const signatureAfter = (message) => {
    const at = buyer.calls.findIndex((call) => call.name === 'wallet' && call.args.request.params?.[0] === message);
    return `TEST-signature-${at + 1}`;
  };
  assert.equal(argsOf('agreementBeginAccept').buyerProofSignature, signatureAfter('TEST-begin-message'));
  assert.equal(argsOf('agreementBeginRequest').address, WALLET);
  assert.equal(argsOf('agreementIdentityAccept').presentationSignature, signatureAfter('TEST-identity-message'));
  assert.equal(argsOf('agreementPlan').signature, argsOf('agreementIdentityAccept').presentationSignature, 'the plan reuses the identity signature');
  assert.deepEqual(Object.keys(argsOf('agreementContextAccept')).sort(), ['operationId', 'token']);
  const steps = record.steps.map((row) => row.step);
  assert.deepEqual(steps.slice(1, 7), ['agreement-begin-request', 'agreement-begin-accept', 'agreement-identity', 'agreement-delegation',
    'agreement-identity-accept', 'agreement-context-accept']);
  assert.ok(record.steps.slice(0, 8).every((row) => row.outcome === 'ok'));
  assert.equal(record.success, true);
});

test('a purchase without a delegated seller channel stops at the begin request with no wallet signature', async () => {
  const passive = passiveService();
  const buyer = happyBuyer();
  buyer.on('agreementBeginRequest', () => { throw Object.assign(new Error('the seller has no delegated session channel'), { code: 'seller_agent_unavailable' }); });
  const { record, latch } = await drive({ buyer, passiveReadback: { service: passive } });
  assert.equal(buyer.requestCount('sign'), 0);
  assert.equal(buyer.count('agreementIdentity'), 0);
  assert.deepEqual(record.steps.find((row) => row.step === 'agreement-begin-request'), { step: 'agreement-begin-request', outcome: 'refused', code: 'seller_agent_unavailable' });
  assert.equal(latch.reason(), 'refused');
  assert.equal(record.stop.reason, 'refused');
  assert.ok(passive.calls.length > 0, 'the passive readback ran');
  assert.equal(record.success, false);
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
  for (const name of ['accountId', 'listingId', 'version', 'seller', 'publicEndpoint', 'idempotencyKey', 'walletAddress', 'protocol']) {
    const buyer = happyBuyer();
    const record = createRunRecord('2026-11-01T12:00:00.000Z');
    const selection = { ...SELECTION, [name]: undefined };
    await assert.rejects(runPurchase({ buyer, passiveReadback: { service: passiveService() }, latch: createRunLatch(), record, selection, clock: testClock() }), TypeError, name);
    assert.equal(buyer.calls.length, 0, `${name}: no call`);
  }
});

for (const stage of ['seller-committed', 'payment-observed', 'payment-evidenced', 'native-payment-evidence-held', 'delivery-rejected']) {
  test(`verified payment at ${stage} cannot finish without authenticated delivery`, async () => {
    const buyer = happyBuyer();
    let reads = 0;
    buyer.on('verifyDeal', () => {
      reads += 1;
      if (reads > 1) throw Object.assign(new Error('delivery unavailable'), { code: 'delivery_unavailable' });
      return { operation: operation('settled_verified', stage), verification: { outcome: 'verified' } };
    });
    const { record } = await drive({ buyer });
    assert.equal(record.success, false);
    assert.equal(record.readback[0].result, 'verified', 'payment alone is verified');
    assert.equal(record.steps.some((row) => row.step === 'verify-deal-poll' && row.outcome === 'ok'), false);
  });
}

for (const stage of ['delivery-ready', 'delivered']) {
  test(`authenticated ${stage} from the report finishes without another active poll`, async () => {
    const buyer = happyBuyer();
    buyer.on('reportWalletResult', () => ({ operation: operation('settled_verified', stage) }));
    const { record } = await drive({ buyer });
    assert.equal(record.success, true);
    assert.equal(buyer.count('verifyDeal'), 0);
    assert.ok(record.steps.some((row) => row.step === 'verify-deal-poll' && row.code === 'authenticated_deliverable'));
  });
}

test('payment handoff compares the payload against the independently agreed price', async () => {
  const buyer = happyBuyer();
  buyer.on('approve', () => ({ operation: operation('payment_handoff', 'seller-committed'), payload: { content: { amount: '5000000000' } } }));
  buyer.on('wallet', (request, options) => {
    if (request.method === 'sign') return { success: true, data: { signature: 'TEST-signature' } };
    assert.equal(options.agreedAmountOs, '2500000000');
    assert.notEqual(options.agreedAmountOs, request.params[0].content.amount);
    return { success: false, error: { code: 'paid_amount_mismatch' } };
  });
  const { record } = await drive({ buyer });
  assert.equal(record.steps.find((row) => row.step === 'payment-handoff').code, 'paid_amount_mismatch');
  assert.equal(buyer.count('reportWalletResult'), 0);
});

for (const field of ['accountId', 'walletAddress', 'protocol']) {
  test(`a changed selection ${field} refuses before prepare`, async () => {
    const buyer = happyBuyer();
    await assert.rejects(runPurchase({ buyer, selection: { ...SELECTION, [field]: 'changed' }, passiveReadback: { service: passiveService() },
      record: createRunRecord('2026-11-01T12:00:00.000Z'), latch: createRunLatch(), clock: testClock() }), TypeError);
    assert.equal(buyer.calls.length, 0);
  });
}

for (const boundary of ['agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept',
  'agreementContextAccept', 'agreementPlan', 'agreementSubmit', 'issueApprovalChallenge', 'approve', 'nativePaymentLane', 'TEST-begin-message', 'TEST-delegation-message', 'TEST-identity-message', 'TEST-agreement-message', 'TEST-anchor-message', 'TEST-approval-message', 'sendTransaction', 'reportWalletResult', 'verifyDeal']) {
  test(`when ${boundary} crosses the token deadline the buyer starts no further signature, send or report`, async () => {
    const clock = testClock(1_000), buyer = happyBuyer();
    buyer.on('agreementPlan', () => ({ operation: operation('agreement_pending', 'agreement-signing'), request: {
      agreementMessage: 'TEST-agreement-message', anchorMessage: 'TEST-anchor-message' } }));
    let callsAtExpiry;
    const wrap = (original, matches) => async (...args) => {
      const answer = await original(...args);
      if (matches(...args)) { clock.setNow(841_000); callsAtExpiry = buyer.calls.length; }
      return answer;
    };
    if (boundary.startsWith('TEST-') || boundary === 'sendTransaction') {
      buyer.wallet.request = wrap(buyer.wallet.request, (request) => request.method === boundary || request.params[0] === boundary);
    } else buyer.service[boundary] = wrap(buyer.service[boundary], () => true);
    const { record } = await drive({ buyer, clock });
    assert.ok(callsAtExpiry !== undefined, 'the boundary was reached');
    assert.equal(buyer.calls.length, callsAtExpiry, 'no active call after expiry');
    assert.equal(record.success, false);
    assert.equal(record.stop.reason, 'unknown-outcome');
    assert.equal(clock.pending(), 0);
  });
}

test('an active verification call has its own aborting deadline and clears its timer', async () => {
  const clock = testClock(), buyer = happyBuyer();
  let signal;
  buyer.on('verifyDeal', (request) => {
    signal = request.signal;
    clock.advance(300_000);
    return new Promise(() => {});
  });
  const { record } = await drive({ buyer, clock });
  assert.equal(signal.aborted, true);
  assert.equal(record.success, false);
  assert.equal(record.stop.reason, 'unknown-outcome');
  assert.equal(clock.pending(), 0);
});

test('the thirty-minute run deadline never extends the fourteen-minute token window', async () => {
  const clock = testClock(), latch = createRunLatch(), disarm = armRunDeadline({ clock, latch });
  const buyer = happyBuyer();
  buyer.on('issueApprovalChallenge', () => { clock.advance(840_000); return { message: 'TEST-approval-message' }; });
  const { record } = await drive({ buyer, clock, latch });
  disarm();
  assert.equal(record.stop.reason, 'unknown-outcome');
  assert.equal(buyer.requestCount('sendTransaction'), 0);
  assert.equal(buyer.count('approve'), 0);
  assert.equal(clock.pending(), 0);
});

test('a returned earlier identity route refuses step_repeated without another signature or payment', async () => {
  const buyer = happyBuyer();
  buyer.on('agreementDelegation', () => ({ operation: operation('agreement_pending', 'identity'), message: 'TEST-identity-message' }));
  buyer.on('agreementPlan', () => ({ operation: operation('agreement_pending', 'identity'), request: { agreementMessage: 'TEST-agreement-message' } }));
  const { record } = await drive({ buyer });
  assert.equal(record.success, false);
  assert.equal(buyer.count('agreementIdentity'), 1);
  assert.equal(buyer.count('agreementPlan'), 1);
  assert.equal(buyer.requestCount('sendTransaction'), 0);
  assert.equal(record.stop.reason, 'refused');
  assert.ok(record.steps.some((row) => row.code === 'step_repeated' && row.outcome === 'refused'));
  assert.equal(buyer.requestCount('sign'), 3);
});

test('a verification answer crossing its per-call deadline is incomplete even before the token window ends', async () => {
  const clock = testClock(), buyer = happyBuyer();
  buyer.on('verifyDeal', () => {
    clock.setNow(clock.now() + 300_000);
    return { operation: operation('settled_verified', 'delivery-ready'), verification: { outcome: 'verified' } };
  });
  const { record } = await drive({ buyer, clock });
  assert.equal(record.success, false);
  assert.equal(record.stop.code, 'active_verification_deadline');
  assert.equal(record.stop.reason, 'unknown-outcome');
  assert.equal(buyer.count('verifyDeal'), 1);
});

test('delivery evidence survives finish but a passive answer after the window cannot make the run successful', async () => {
  const clock = testClock(), buyer = happyBuyer(), passive = passiveService();
  passive.verifyDeal = async () => {
    clock.setNow(845_000);
    return { verification: { outcome: 'readback_only', authority: 'unqualified_host', observation: { status: 'included' }, termsMatch: true } };
  };
  const { record } = await drive({ buyer, clock, passiveReadback: { service: passive } });
  assert.equal(record.success, false);
  assert.ok(record.steps.some((step) => step.code === 'authenticated_deliverable'));
  assert.equal(record.stop.reason, 'unknown-outcome');
});

for (const stage of ['delivery-ready', 'delivered']) {
  for (const outcome of ['pending', 'rejected', 'unverified', undefined]) {
    test(`an unverified ${stage} poll with ${outcome} evidence stops active observation`, async () => {
      const buyer = happyBuyer({ verifyAnswers: [{ operation: operation('settled_verified', stage), verification: { outcome } }] });
      const { record } = await drive({ buyer });
      assert.equal(buyer.count('verifyDeal'), 1);
      assert.equal(record.stop.reason, 'unknown-outcome');
      assert.equal(record.success, false);
      assert.equal(record.readback[0].result, 'verified');
    });
  }
}

for (const read of ['verifyDeal', 'status']) {
  test(`a passive ${read} deadline latches an unknown outcome before the token cutoff`, async () => {
    const clock = testClock(), passive = passiveService();
    passive[read] = () => { clock.advance(300_000); return new Promise(() => {}); };
    const { record } = await drive({ buyer: happyBuyer(), clock, passiveReadback: { service: passive } });
    assert.equal(record.stop.reason, 'unknown-outcome');
    assert.equal(record.success, false);
    assert.ok(record.readback.some((row) => row.result === 'incomplete' && row.causeCode === 'readback_deadline'));
    assert.equal(record.steps.find((row) => row.step === 'readback').outcome, 'incomplete');
    record.endedAt = record.startedAt;
    let written;
    await writeResultRecord({ writeFile: async (line) => { written = JSON.parse(line); }, sync: async () => {} }, record);
    assert.equal(written.stop.action, 'readback_same_state_dir_before_new_buy');
    assert.equal(clock.pending(), 0);
  });
}

for (const boundary of ['report-error', 'report-deadline', 'send-deadline', 'send-interrupt']) {
  test(`a returned payment hash survives ${boundary} and names the failing step`, async () => {
    const buyer = happyBuyer(), clock = testClock(), latch = createRunLatch();
    if (boundary.startsWith('report')) buyer.on('reportWalletResult', () => {
      if (boundary === 'report-error') throw Object.assign(new Error('report failed'), { code: 'outcome_unknown' });
      clock.advance(840_000);
      return { operation: operation('broadcast_reported', 'seller-committed') };
    });
    else buyer.on('wallet', (request) => {
      if (request.method === 'sign') return { success: true, data: { signature: 'TEST-signature' } };
      if (boundary === 'send-deadline') clock.advance(840_000);
      else latch.stop('operator-interrupt');
      return { success: true, data: { hash: PAY_HASH } };
    });
    const { record } = await drive({ buyer, clock, latch });
    assert.ok(record.transactions.some((row) => row.hash === PAY_HASH));
    const failure = record.steps.find((row) => row.outcome !== 'ok');
    assert.equal(failure.step, boundary.startsWith('report') ? 'payment-report' : 'payment-handoff');
    assert.equal(buyer.count('reportWalletResult'), boundary.startsWith('report') ? 1 : 0);
    assert.equal(record.success, false);
  });
}

const writtenStop = async (record) => {
  record.endedAt = record.startedAt;
  let written;
  await writeResultRecord({ writeFile: async (line) => { written = JSON.parse(line); }, sync: async () => {} }, record);
  return written.stop;
};
const coded = (code, extra = {}) => Object.assign(new Error('TEST ' + code), { code, ...extra });
const NAMED = { hash: PAY_HASH, nonce: 2 };
for (const [name, arrange, hashes, code] of [
  ['the wallet refuses', (buyer) => buyer.on('send', () => ({ success: false, data: null, error: { code: 'user_rejected' } })), 0, 'user_rejected'],
  ['the node rejects the broadcast', (buyer) => buyer.on('send', () => ({ success: false, data: NAMED, error: { code: 'broadcast_rejected' } })), 1, 'broadcast_rejected'],
  ['the wallet reports a lost answer', (buyer) => buyer.on('send', () => ({ success: false, data: NAMED, error: { code: 'outcome_unknown' } })), 1, 'outcome_unknown'],
  ['the wallet throws with the transaction', (buyer) => buyer.on('send', () => { throw coded('test_lost', { data: NAMED }); }), 1, 'test_lost'],
  ['the wallet names no transaction', (buyer) => buyer.on('send', () => ({ success: true, data: {} })), 0, 'wallet_result_invalid'],
  ['the report is refused', (buyer) => buyer.on('reportWalletResult', () => { throw coded('profile_not_admitted'); }), 1, 'profile_not_admitted'],
  ['a delivery read is refused', (buyer) => buyer.on('verifyDeal', () => { throw coded('profile_not_admitted'); }), 1, 'profile_not_admitted'],
  ['the operator interrupts', (buyer, latch) => buyer.on('send', () => { latch.stop('operator-interrupt'); return { success: true, data: NAMED }; }), 1, 'run_stopped'],
  ['the token window ends', (buyer, latch, clock) => buyer.on('send', () => { clock.setNow(845_000); return { success: true, data: NAMED }; }), 1, 'token_window_elapsed'],
]) {
  test(`once the wallet was asked to send, the record says the payment may be out when ${name}`, async () => {
    const buyer = happyBuyer(), latch = createRunLatch(), clock = testClock();
    let send = () => ({ success: true, data: NAMED });
    const on = buyer.on;
    buyer.on = (method, handler) => (method === 'send' ? (send = handler, buyer) : on(method, handler));
    buyer.on('wallet', (request) => (request.method === 'sendTransaction' ? send() : { success: true, data: { signature: 'TEST-signature' } }));
    arrange(buyer, latch, clock);
    const { record } = await drive({ buyer, latch, clock });
    assert.equal(record.success, false);
    assert.deepEqual(record.transactions.filter((row) => row.step === 'payment-report'), Array(hashes).fill({ step: 'payment-report', hash: PAY_HASH }));
    assert.deepEqual(await writtenStop(record), { reason: 'unknown-outcome', code, action: 'readback_same_state_dir_before_new_buy' });
    assert.equal(buyer.requestCount('sendTransaction'), 1);
  });
}

test('a send followed by an unverified readback warns even after the active service saw settlement', async () => {
  const buyer = happyBuyer(), messages = [];
  const service = { ...passiveService(), verifyDeal: async () => ({ verification: { outcome: 'unverified' } }) };
  const { record } = await drive({ buyer, passiveReadback: { service }, onHeld: message => messages.push(message) });
  assert.equal(record.stop.reason, 'unknown-outcome');
  assert.equal(record.stop.code, 'payment_read_unverified');
  assert.equal(buyer.requestCount('sendTransaction'), 1);
  assert.deepEqual(messages, ['The payment is still unresolved. The wallet remains held. Do not pay again.']);
});

test('a refusal before the wallet is asked to send stays refused', async () => {
  const buyer = happyBuyer(), messages = [];
  buyer.on('nativePaymentLane', () => { throw coded('native_payment_lane_held'); });
  const { record } = await drive({ buyer, onHeld: message => messages.push(message) });
  assert.deepEqual(messages, ['The payment is still unresolved. The wallet remains held. Do not pay again.']);
  assert.deepEqual(await writtenStop(record), { reason: 'refused', code: 'native_payment_lane_held' });
  assert.equal(buyer.requestCount('sendTransaction'), 0);
});

for (const method of ['agreementIdentity', 'agreementDelegation', 'agreementPlan']) {
  for (const stage of ['bootstrap-failed', 'unexpected']) {
    test(`the state returned by ${method} at ${stage} is routed before its next signature`, async () => {
      const buyer = happyBuyer();
      let signatures;
      buyer.on(method, () => {
        signatures = buyer.requestCount('sign');
        return { operation: operation('agreement_pending', stage), delegation: { message: 'TEST-delegation-message' },
          message: 'TEST-identity-message', request: { agreementMessage: 'TEST-agreement-message', anchorMessage: 'TEST-anchor-message' } };
      });
      const { record } = await drive({ buyer });
      assert.equal(buyer.requestCount('sign'), signatures);
      assert.equal(buyer.requestCount('sendTransaction'), 0);
      assert.equal(record.stop.reason, stage === 'bootstrap-failed' ? 'refused' : 'unknown-outcome');
    });
  }
}

test('an unchanged selection prepares once with exactly the purchase service fields', async () => {
  const buyer = happyBuyer();
  await drive({ buyer });
  assert.deepEqual(buyer.calls.filter((call) => call.name === 'prepare').map((call) => call.args), [[{
    accountId: ACCOUNT, listingId: SELECTION.listingId, version: SELECTION.version, seller: SELECTION.seller,
    idempotencyKey: SELECTION.idempotencyKey, walletAddress: WALLET, protocol: SELECTION.protocol,
  }]]);
});

for (const [status, stages] of [
  ['broadcast_reported', ['seller-committed', 'payment-observed']],
  ['settled_verified', ['seller-committed', 'payment-observed', 'payment-evidenced', 'native-payment-evidence-held']],
]) {
  for (const stage of stages) {
    for (const source of ['reportWalletResult', 'verifyDeal']) {
      test(`the runner polls ${status}/${stage} returned by ${source} without another payment`, async () => {
        const buyer = happyBuyer({ verifyAnswers: [
          ...(source === 'verifyDeal' ? [{ operation: operation(status, stage), verification: { outcome: 'pending' } }] : []),
          { operation: operation('settled_verified', 'delivered'), verification: { outcome: 'verified' } },
        ] });
        if (source === 'reportWalletResult') buyer.on(source, () => ({ operation: operation(status, stage) }));
        const { record } = await drive({ buyer });
        assert.equal(record.success, true);
        assert.equal(buyer.count('prepare'), 1);
        assert.equal(buyer.requestCount('sendTransaction'), 1);
        assert.equal(buyer.count('reportWalletResult'), 1);
        assert.equal(buyer.count('verifyDeal'), source === 'verifyDeal' ? 2 : 1);
      });
    }
  }
}

test('an Agreement still awaiting its anchor stops before payment', async () => {
  const buyer = happyBuyer();
  buyer.on('agreementSubmit', () => ({ operation: operation('agreement_pending', 'agreement-signing') }));
  const { record } = await drive({ buyer });
  assert.equal(record.stop.reason, 'refused');
  assert.equal(record.steps.find((row) => row.code === 'agreement_commit_pending').step, 'agreement-submit');
  assert.equal(buyer.count('issueApprovalChallenge'), 0);
  assert.equal(buyer.requestCount('sendTransaction'), 0);
});

for (const stop of ['deadline', 'interrupt']) {
  test(`a returned Agreement CREATE hash survives ${stop} before any payment`, async () => {
    const buyer = happyBuyer(), clock = testClock(), latch = createRunLatch();
    const submit = buyer.service.agreementSubmit;
    buyer.service.agreementSubmit = async (request) => {
      const answer = await submit(request);
      if (stop === 'deadline') clock.advance(840_000);
      else latch.stop('operator-interrupt');
      return answer;
    };
    const { record } = await drive({ buyer, clock, latch });
    assert.deepEqual(record.transactions, [{ step: 'agreement-submit', hash: CREATE_HASH }]);
    assert.equal(buyer.count('agreementSubmit'), 1);
    assert.equal(buyer.count('issueApprovalChallenge'), 0);
    assert.equal(buyer.requestCount('sendTransaction'), 0);
    assert.equal(record.stop.reason, stop === 'deadline' ? 'unknown-outcome' : 'operator-interrupt');
    assert.equal(record.success, false);
  });
}

for (const source of ['reportWalletResult', 'verifyDeal']) {
  for (const [status, stage] of [
    ['agreement_pending', 'identity'], ['agreement_pending', 'agreement-signing'],
    ['awaiting_approval', 'seller-committed'], ['payment_handoff', 'seller-committed'],
  ]) {
    test(`a second attempt at CREATE or payment is step_repeated with zero additional signatures or broadcasts: ${source}/${status}/${stage}`, async () => {
      const buyer = happyBuyer(), passive = passiveService();
      buyer.on(source, () => ({ operation: operation(status, stage) }));
      const { record, clock } = await drive({ buyer, passiveReadback: { service: passive } });
      assert.equal(record.stop.reason, 'refused');
      assert.ok(record.steps.some((row) => row.code === 'step_repeated' && row.outcome === 'refused'));
      for (const method of METHOD_NAMES.filter((name) => name !== 'verifyDeal')) assert.equal(buyer.count(method), 1, method);
      assert.equal(buyer.count('verifyDeal'), source === 'verifyDeal' ? 1 : 0);
      assert.equal(buyer.requestCount('sign'), 5);
      assert.equal(buyer.requestCount('sendTransaction'), 1);
      assert.equal(passive.calls.length, 2);
      assert.equal(record.success, false);
      assert.equal(clock.pending(), 0);
    });
  }
}

for (const source of ['reportWalletResult', 'verifyDeal']) {
  for (const stage of [undefined, null, '', 0, {}, 'unexpected-stage', 'identity', 'agreement-signing', 'agreement-anchored', 'bootstrap-failed']) {
    test(`reported payment refuses an inadmissible stage without another active call: ${source}/${JSON.stringify(stage)}`, async () => {
      const buyer = happyBuyer(), passive = passiveService();
      let answers = 0;
      buyer.on(source, () => ++answers === 1 ? { operation: operation('broadcast_reported', stage) }
        : { operation: operation('settled_verified', 'delivery-ready'), verification: { outcome: 'verified' } });
      const { record } = await drive({ buyer, passiveReadback: { service: passive } });
      const failed = stage === 'bootstrap-failed';
      assert.equal(record.stop.reason, failed ? 'refused' : 'unknown-outcome');
      assert.ok(record.steps.some((row) => row.code === (failed ? 'bootstrap_failed' : 'unexpected_purchase_state')));
      assert.equal(buyer.count('verifyDeal'), source === 'verifyDeal' ? 1 : 0);
      assert.equal(buyer.requestCount('sendTransaction'), 1);
      assert.equal(passive.calls.length, 2);
    });
  }
}

test('the routing table rejects malformed wildcard values and names every retained payment stage', () => {
  for (const value of [undefined, null, '', 0, {}, []]) {
    assert.equal(resolveNextStep(operation(value, 'bootstrap-failed'), 'prepare'), null);
    assert.equal(resolveNextStep(operation('broadcast_reported', 'bootstrap-failed'), value), null);
    for (const status of ['broadcast_reported', 'settled_verified']) {
      assert.equal(resolveNextStep(operation(status, value), 'reportWalletResult'), null);
    }
  }
  for (const stage of ['seller-committed', 'payment-observed', 'payment-evidenced', 'native-payment-evidence-held', 'delivery-ready', 'delivered']) {
    for (const completed of ['reportWalletResult', 'verify-deal-poll']) {
      assert.equal(resolveNextStep(operation('broadcast_reported', stage), completed), 'poll');
    }
  }
});

for (const stage of ['agreement-signing', 'agreement-anchored']) {
  test(`the paid world advances commitment rechecks from ${stage} without manual clock ticks`, async (t) => {
    const world = { prepared: [] };
    const clock = scriptedClock(world), latch = createRunLatch();
    const buyer = happyBuyer({ prepareHook: () => world.prepared.push(RETAINED_ID) });
    const pending = () => ({ operation: operation('agreement_pending', stage) });
    buyer.on('agreementSubmit', pending).on('protocolRecheck', pending);
    // The scripted buyer needs only microtasks. Release a stranded sleep so a regression fails promptly.
    const guard = setImmediate(() => latch.stop('deadline'));
    t.after(() => clearImmediate(guard));
    const { record } = await drive({ buyer, clock, latch });
    assert.equal(buyer.count('protocolRecheck'), COMMIT_WAIT_MAX_ATTEMPTS);
    assert.equal(record.stop.code, 'agreement_commit_pending');
    assert.equal(clock.timers.size, 0);
  });
}

function pendingAgreement(protocol) {
  return { operation: operation('agreement_pending', protocol.stage, { state: { protocol } }) };
}

function commitAnswer(refusal) {
  const scope = { jobId: 'job', buyer: 'buyer', seller: 'seller' };
  const entry = { ...scope, stage: 'answered', revision: 1, route: DACS_SELLER_HTTP_PATHS.commitments, refusal };
  return pendingAgreement({ stage: 'agreement-anchored', sessionBegin: { scope }, delegatedCommandHandoffs: { commit: entry } });
}

test('a refused CREATE or a final seller answer stops before the first commitment timer', async () => {
  const create = (reason) => pendingAgreement({ stage: 'agreement-signing',
    attempts: [{ step: 'agreement', outcome: 'indeterminate', reason: `agreement-anchor: ${reason}` }] });
  const end = Date.parse('2026-11-01T12:10:00.000Z');
  const ended = pendingAgreement({ stage: 'agreement-anchored',
    sessionCommandCapability: { expiresAt: end }, sessionBegin: { scope: { expiresAt: end },
      approvalSnapshot: { purchaseId: RETAINED_ID, buyer: ACCOUNT, bindingDigest: CREATE_HASH, approved: null,
        signedRev: null, originalDeadline: end, currentDeadline: end, expiresAt: end } },
    attempts: [{ step: 'commitment', at: new Date(end).toISOString() }] });
  for (const [answer, code] of [
    [create('the Agreement CREATE was refused and nothing was signed (write-fee-cap)'), 'write-fee-cap'],
    [create('confirm_rejected'), 'agreement_commit_pending'],
    [commitAnswer({ status: 408, error: 'seller_session_expired' }), 'commitment_required'],
    [ended, 'session_key_expired'],
  ]) {
    const buyer = happyBuyer(), clock = testClock(), start = clock.now();
    buyer.on('agreementSubmit', () => answer);
    const { record } = await drive({ buyer, clock });
    assert.equal(record.stop.reason, 'refused');
    assert.equal(record.stop.code, code);
    assert.equal(clock.now(), start, code);
    assert.equal(clock.pending(), 0);
    assert.equal(buyer.count('protocolRecheck'), 0);
    assert.equal(buyer.count('issueApprovalChallenge'), 0);
    assert.equal(buyer.requestCount('sendTransaction'), 0);
  }
});

test('an expired request can be retried once the gap passes, but an ended session stops the next wait', async () => {
  const buyer = happyBuyer(), clock = testClock(), start = clock.now();
  buyer.on('agreementSubmit', () => commitAnswer({ status: 408, error: 'peer_expired' }));
  buyer.on('protocolRecheck', () => commitAnswer({ status: 408, error: 'seller_session_expired' }));
  const { record } = await drive({ buyer, clock });
  assert.deepEqual(record.stop, { reason: 'refused', code: 'commitment_required' });
  assert.equal(clock.now() - start, COMMIT_WAIT_INTERVAL_MS);
  assert.equal(clock.pending(), 0);
  assert.equal(buyer.count('protocolRecheck'), 1);
  assert.equal(buyer.requestCount('sendTransaction'), 0);
});

test('a stop during an unanswered commitment recheck releases its timer without another tick', async () => {
  const buyer = happyBuyer(), latch = createRunLatch();
  buyer.on('agreementSubmit', () => pendingAgreement({ stage: 'agreement-anchored' }));
  buyer.on('protocolRecheck', () => {
    latch.stop('operator-interrupt');
    return new Promise(() => {});
  });
  const { record, clock } = await drive({ buyer, latch });
  assert.equal(record.stop.reason, 'operator-interrupt');
  assert.equal(clock.pending(), 0);
  assert.equal(buyer.count('protocolRecheck'), 1);
  assert.equal(buyer.requestCount('sendTransaction'), 0);
});

test('agreementCommitPending waits and rechecks via protocolRecheck without a new submit or signature until seller commits', async () => {
  const buyer = happyBuyer();
  let rechecks = 0;
  buyer.on('agreementSubmit', () => ({ operation: operation('agreement_pending', 'agreement-signing') }));
  buyer.on('protocolRecheck', () => {
    rechecks += 1;
    if (rechecks < 3) return { operation: operation('agreement_pending', 'agreement-anchored') };
    return { operation: operation('awaiting_approval', 'seller-committed', { state: { protocol: { stage: 'seller-committed',
      agreement: { anchorReceipt: { transactionRef: { value: CREATE_HASH } } } } } }) };
  });
  const { record } = await drive({ buyer });
  assert.equal(record.success, true);
  assert.equal(rechecks, 3);
  assert.equal(buyer.count('agreementSubmit'), 1);
  assert.equal(buyer.count('protocolRecheck'), 3);
  assert.equal(buyer.requestCount('sign'), 5);
  assert.equal(buyer.requestCount('sendTransaction'), 1);
});

test('agreementCommitPending stops at the attempt count limit with fixed code and continue action and pays nothing', async () => {
  const buyer = happyBuyer();
  buyer.on('agreementSubmit', () => ({ operation: operation('agreement_pending', 'agreement-anchored') }));
  buyer.on('protocolRecheck', () => ({ operation: operation('agreement_pending', 'agreement-anchored') }));
  const { record, latch } = await drive({ buyer });
  assert.equal(record.success, false);
  assert.equal(latch.reason(), 'refused');
  assert.equal(buyer.count('agreementSubmit'), 1);
  assert.equal(buyer.count('protocolRecheck'), COMMIT_WAIT_MAX_ATTEMPTS);
  assert.equal(buyer.count('issueApprovalChallenge'), 0);
  assert.equal(buyer.requestCount('sendTransaction'), 0);
  assert.deepEqual(record.stop, { reason: 'refused', code: 'agreement_commit_pending', action: 'continue_same_command' });
  assert.deepEqual(record.steps.find((row) => row.outcome === 'refused'), { step: 'agreement-submit', outcome: 'refused', code: 'agreement_commit_pending' });
});

test('agreementCommitPending stops at the time limit inside the token window even below the attempt count limit', async () => {
  const buyer = happyBuyer(), clock = testClock();
  buyer.on('agreementSubmit', () => ({ operation: operation('agreement_pending', 'agreement-anchored') }));
  buyer.on('protocolRecheck', () => {
    clock.advance(COMMIT_WAIT_DEADLINE_MS);
    return { operation: operation('agreement_pending', 'agreement-anchored') };
  });
  const { record } = await drive({ buyer, clock });
  assert.equal(record.success, false);
  assert.equal(buyer.count('protocolRecheck'), 1);
  assert.equal(buyer.count('agreementSubmit'), 1);
  assert.equal(buyer.requestCount('sendTransaction'), 0);
  assert.deepEqual(record.stop, { reason: 'refused', code: 'agreement_commit_pending', action: 'continue_same_command' });
});

test('agreementCommitPending stops when the remaining token window runs out before the commit wait deadline', async () => {
  const buyer = happyBuyer();
  const base = testClock();
  const clock = {
    ...base,
    setTimer(fire, ms) {
      if (ms > 0 && ms <= COMMIT_WAIT_INTERVAL_MS) { base.advance(ms); fire(); return 0; }
      return base.setTimer(fire, ms);
    },
  };
  buyer.on('prepare', () => {
    clock.advance(840_000 - COMMIT_WAIT_INTERVAL_MS * 2 - 1_000);
    return { operation: operation('agreement_pending', 'identity') };
  });
  buyer.on('agreementSubmit', () => ({ operation: operation('agreement_pending', 'agreement-anchored') }));
  buyer.on('protocolRecheck', () => ({ operation: operation('agreement_pending', 'agreement-anchored') }));
  const { record } = await drive({ buyer, clock });
  assert.equal(record.success, false);
  assert.ok(buyer.count('protocolRecheck') <= 2);
  assert.equal(buyer.requestCount('sendTransaction'), 0);
  assert.equal(record.stop.code, 'token_window_elapsed');
  assert.equal(record.stop.reason, 'unknown-outcome');
});

test('agreementCommitPending stops immediately when the purchase has a sellerSuspension or when the latch stops', async () => {
  const suspended = happyBuyer();
  suspended.on('agreementSubmit', () => ({ operation: operation('agreement_pending', 'agreement-anchored',
    { state: { protocol: { stage: 'agreement-anchored', sellerSuspension: { id: 'susp_1' } } } }) }));
  const suspendedRun = await drive({ buyer: suspended });
  assert.equal(suspended.count('protocolRecheck'), 0);
  assert.deepEqual(suspendedRun.record.stop, { reason: 'refused', code: 'purchase_suspended' });

  const buyer = happyBuyer(), latch = createRunLatch();
  buyer.on('agreementSubmit', () => ({ operation: operation('agreement_pending', 'agreement-anchored') }));
  buyer.on('protocolRecheck', () => {
    latch.stop('operator-interrupt');
    return { operation: operation('agreement_pending', 'agreement-anchored') };
  });
  const interrupted = await drive({ buyer, latch });
  assert.equal(buyer.count('protocolRecheck'), 1);
  assert.equal(interrupted.record.stop.reason, 'operator-interrupt');
});

test('agreementCommitPending routes an authenticated agreement_rejected from protocolRecheck as refused', async () => {
  const buyer = happyBuyer();
  buyer.on('agreementSubmit', () => ({ operation: operation('agreement_pending', 'agreement-anchored') }));
  buyer.on('protocolRecheck', () => ({ operation: operation('agreement_rejected', 'agreement-rejected') }));
  const { record } = await drive({ buyer });
  assert.equal(record.success, false);
  assert.equal(buyer.count('protocolRecheck'), 1);
  assert.equal(buyer.requestCount('sendTransaction'), 0);
  assert.deepEqual(record.stop, { reason: 'refused', code: 'agreement_rejected' });
});

test('agreementCommitPending continues past a throwing recheck and stops with agreement_commit_pending when failures persist', async () => {
  const transient = happyBuyer();
  let calls = 0;
  transient.on('agreementSubmit', () => ({ operation: operation('agreement_pending', 'agreement-anchored') }));
  transient.on('protocolRecheck', () => {
    calls += 1;
    if (calls === 1) throw new Error('temporary failure');
    return { operation: operation('awaiting_approval', 'seller-committed', { state: { protocol: { stage: 'seller-committed',
      agreement: { anchorReceipt: { transactionRef: { value: CREATE_HASH } } } } } }) };
  });
  const okRun = await drive({ buyer: transient });
  assert.equal(okRun.record.success, true);
  assert.equal(calls, 2);

  const failing = happyBuyer();
  failing.on('agreementSubmit', () => ({ operation: operation('agreement_pending', 'agreement-anchored') }));
  failing.on('protocolRecheck', () => { throw new Error('temporary failure'); });
  const failRun = await drive({ buyer: failing });
  assert.equal(failRun.record.success, false);
  assert.equal(failing.count('protocolRecheck'), COMMIT_WAIT_MAX_ATTEMPTS);
  assert.deepEqual(failRun.record.stop, { reason: 'refused', code: 'agreement_commit_pending', action: 'continue_same_command' });
});

test('agreementCommitPending records each anchor transaction hash once across repeated rechecks', async () => {
  const buyer = happyBuyer();
  let calls = 0;
  const commitHash = 'ef'.repeat(32);
  const commitment = Buffer.from(JSON.stringify({ anchorReceipt: { transactionRef: { value: commitHash } } }), 'utf8').toString('base64');
  const pendingOp = (status, stage) => operation(status, stage, { state: { protocol: { stage,
    agreement: { anchorReceipt: { transactionRef: { value: CREATE_HASH } } }, commitment: { anchoredB64: commitment } } } });
  buyer.on('agreementSubmit', () => ({ operation: pendingOp('agreement_pending', 'agreement-anchored') }));
  buyer.on('protocolRecheck', () => {
    calls += 1;
    return { operation: calls < 3 ? pendingOp('agreement_pending', 'agreement-anchored') : pendingOp('awaiting_approval', 'seller-committed') };
  });
  const { record } = await drive({ buyer });
  assert.equal(record.success, true);
  assert.deepEqual(record.transactions.filter((entry) => entry.step === 'agreement-submit'), [
    { step: 'agreement-submit', hash: CREATE_HASH },
    { step: 'agreement-submit', hash: commitHash },
  ]);
});

test('agreementCommitPending reports token_window_elapsed instead of agreement_commit_pending when the window ends before stopPending', async () => {
  const buyer = happyBuyer();
  const base = testClock();
  const clock = {
    ...base,
    setTimer(fire, ms) {
      if (ms > 0 && ms <= COMMIT_WAIT_INTERVAL_MS) { base.advance(ms); fire(); return 0; }
      return base.setTimer(fire, ms);
    },
  };
  delete buyer.service.protocolRecheck;
  buyer.on('agreementSubmit', () => {
    clock.advance(840_000);
    return { operation: operation('agreement_pending', 'agreement-anchored') };
  });
  const { record } = await drive({ buyer, clock });
  assert.equal(record.success, false);
  assert.equal(buyer.requestCount('sendTransaction'), 0);
  assert.deepEqual(record.stop, { reason: 'unknown-outcome', code: 'token_window_elapsed' });
});




test('a two-sided purchase signs the exact Vet message between context acceptance and the Agreement plan', async () => {
  const buyer = happyBuyer({ partyCheck: 'two-sided' });
  const message = '  Vet\r\nα\u0301\n';
  buyer.on('vetStep', ({ signature }) => signature ? { operation: operation('agreement_pending', 'identity') } : { message });
  await drive({ buyer });
  const start = buyer.calls.findIndex(({ name }) => name === 'agreementContextAccept');
  const calls = buyer.calls.slice(start, start + 5);
  assert.deepEqual(calls.map(({ name }) => name), ['agreementContextAccept', 'vetStep', 'wallet', 'vetStep', 'agreementPlan']);
  assert.deepEqual(calls[1].args, calls[0].args);
  assert.deepEqual(calls[2].args.request, { method: 'sign', params: [message] });
  assert.deepEqual(calls[3].args, [{ ...calls[0].args[0], signature: `TEST-signature-${start + 3}` }]);
  assert.equal(buyer.count('vetStep'), 2);
});

test('a refused Vet answer stops a two-sided purchase before the Agreement plan', async () => {
  const buyer = happyBuyer({ partyCheck: 'two-sided' });
  buyer.on('vetStep', ({ signature }) => {
    if (signature) throw Object.assign(new Error('Vet refused'), { code: 'invalid_state' });
    return { message: 'TEST-Vet' };
  });
  const { record } = await drive({ buyer });
  assert.equal(record.stop.reason, 'refused');
  assert.equal(buyer.count('vetStep'), 2);
  assert.equal(buyer.count('agreementPlan'), 0);
  assert.equal(buyer.count('agreementSubmit'), 0);
  assert.equal(buyer.requestCount('sendTransaction'), 0);
});

test('a saved Vet answer supplies the operation without asking for a signature', async () => {
  const buyer = scriptedBuyer();
  const saved = operation('agreement_pending', 'identity');
  buyer.on('vetStep', () => ({ message: null, operation: saved }));
  assert.equal(await driveTwoSidedVetStep({ operation: { terms: { protocol: { partyCheck: 'two-sided' } } },
    vetStep: buyer.service.vetStep, sign: buyer.wallet.request }), saved);
  assert.equal(buyer.count('vetStep'), 1);
  assert.equal(buyer.count('wallet'), 0);
});

test('a one-sided purchase proceeds without a Vet request or signature', async () => {
  const buyer = scriptedBuyer();
  const accepted = operation('agreement_pending', 'identity');
  assert.equal(await driveTwoSidedVetStep({ operation: accepted, vetStep: buyer.service.vetStep, sign: buyer.wallet.request }), accepted);
  assert.equal(buyer.calls.length, 0);
});

test('delivered-evidence-pending keeps polling without sending and reports itself at the token window limit', async () => {
  const clock = testClock(1_000);
  const setTimer = clock.setTimer;
  clock.setTimer = (fire, ms) => {
    if (ms === 2_000) { clock.setNow(clock.now() + ms); fire(); return 0; }
    return setTimer(fire, ms);
  };
  const buyer = happyBuyer({ prepareHook: () => {} });
  buyer.on('verifyDeal', () => ({ operation: operation('settled_verified', 'delivered-evidence-pending'), verification: { outcome: 'pending' } }));
  const { record, latch } = await drive({ buyer, clock });
  assert.equal(latch.reason(), 'unknown-outcome');
  assert.ok(buyer.count('verifyDeal') > 1);
  assert.equal(buyer.count('reportWalletResult'), 1);
  assert.equal(buyer.requestCount('sendTransaction'), 1);
  assert.deepEqual(record.steps.find((row) => row.step === 'verify-deal-poll'), { step: 'verify-deal-poll', outcome: 'incomplete', code: 'delivered_evidence_pending' });
});

test('delivered-evidence-pending is reported when verifyDeal itself crosses the token window deadline', async () => {
  const clock = testClock(1_000);
  const setTimer = clock.setTimer;
  clock.setTimer = (fire, ms) => {
    if (ms === 2_000) { clock.setNow(clock.now() + ms); fire(); return 0; }
    return setTimer(fire, ms);
  };
  const buyer = happyBuyer({ prepareHook: () => {} });
  let calls = 0;
  buyer.on('verifyDeal', () => {
    calls++;
    if (calls === 2) clock.setNow(1_000 + 840_000);
    return { operation: operation('settled_verified', 'delivered-evidence-pending'), verification: { outcome: 'pending' } };
  });
  const { record, latch } = await drive({ buyer, clock });
  assert.equal(latch.reason(), 'unknown-outcome');
  assert.equal(buyer.count('verifyDeal'), 2);
  assert.equal(buyer.count('reportWalletResult'), 1);
  assert.equal(buyer.requestCount('sendTransaction'), 1);
  assert.deepEqual(record.steps.find((row) => row.step === 'verify-deal-poll'), { step: 'verify-deal-poll', outcome: 'incomplete', code: 'delivered_evidence_pending' });
});
