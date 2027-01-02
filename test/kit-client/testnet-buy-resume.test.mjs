// Tests for continuing an open testnet purchase across every saved stage, exclusive run locks,
// selector/price/policy mismatch refusals, ended purchase classification and the original token window.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NATIVE_AGREEMENT_PAYMENT } from '../../packages/dacs-client/src/dacs/native-agreement-payment-consumer.mjs';
import { SELLER_SR2_PUBLIC_PROJECTION } from '../../packages/dacs-client/src/dacs/seller-sr2-agreement-consumer.mjs';
import { payloadHash } from '../../packages/dacs-client/src/dacs/wallet-transactions.mjs';
import { contentHash } from '@kynesyslabs/dacs/canonical';
import { createSelectionBinder, paidRecovery, sellerCommandsResolver } from '../../scripts/testnet-buy/buyer.mjs';
import { createRunLatch } from '../../scripts/testnet-buy/limits.mjs';
import { createRunRecord, resumePurchase } from '../../scripts/testnet-buy/steps.mjs';
import { HOST_STOP_SUSPENSION_CAUSES, PURCHASE_SUSPENDED_MESSAGE, acquirePaymentGuard, acquireRunLock, assertNoUnresolvedPayment, checkResumeListingMatch, checkResumeMatch, classifySavedPurchase, computeTokenWindowEnd, formatMismatchMessage, formatTokenWindowElapsedMessage } from '../../scripts/testnet-buy/resume.mjs';

const ACCOUNT = 'local:TEST-buyer-address';
const WALLET = 'TEST-buyer-address';
const RETAINED_ID = 'pur_0123456789ABCDEF';
const CREATE_HASH = 'cd'.repeat(32);
const PAY_HASH = 'ab'.repeat(32);
const LISTING_HASH = 'ef'.repeat(32);
const SELECTION = Object.freeze({
  accountId: ACCOUNT, listingId: 'TEST-listing', version: 3, seller: 'did:demos:agent:TEST-seller',
  publicEndpoint: 'https://seller.example.com', idempotencyKey: 'resume', walletAddress: WALLET,
  protocol: 'dacs-sr2-wallet-agreement',
});
const TERMS = Object.freeze({
  network: 'testnet', domain: { chainIdentity: 'TEST-chain' },
  listing: { listingId: 'TEST-listing', version: 3, contentHash: LISTING_HASH },
  seller: { claim: 'did:demos:agent:TEST-seller', payee: 'TEST-payee' },
  buyer: { accountId: ACCOUNT, wallet: WALLET },
  price: { amountOs: '2500000000' },
  preparedAt: '2026-11-01T12:00:00.000Z',
});

const op = (status, protocol, terms = TERMS) => ({
  id: RETAINED_ID, accountId: ACCOUNT, status, terms, state: { protocol },
});

function clock({ start = 5_000 } = {}) {
  let now = start, nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fire, ms) {
      if (ms === 2_000 || ms === 5_000) { now += ms; fire(); return 0; }
      const key = nextId++;
      timers.set(key, { at: now + ms, fire });
      return key;
    },
    clearTimer(key) { timers.delete(key); },
    advance(ms) {
      now += ms;
      for (const [key, timer] of [...timers]) if (timer.at <= now) { timers.delete(key); timer.fire(); }
    },
  };
}

function passiveService() {
  return {
    calls: [],
    async verifyDeal(request) {
      this.calls.push(request);
      return { verification: { outcome: 'readback_only', authority: 'unqualified_host', observation: { status: 'included' }, termsMatch: true } };
    },
    status() { return {}; },
  };
}

function makeBuyer(getOperation) {
  const calls = [], signs = [], sends = [], handlers = new Map();
  const track = (name, args) => calls.push({ name, args });
  const methods = [
    'prepare', 'agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation',
    'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan', 'agreementSubmit', 'protocolRecheck',
    'issueApprovalChallenge', 'approve', 'prepareHandoff', 'nativePaymentLane', 'reportWalletResult', 'verifyDeal',
  ];
  const service = {};
  if (getOperation) service.cancel = async (request) => {
    track('cancel', [request]);
    const operation = getOperation();
    if (operation.status === 'broadcast_reported') throw Object.assign(new Error('purchase cannot be cancelled'), { code: 'invalid_state' });
    return { cancelled: false, operation };
  };
  for (const name of methods) {
    service[name] = async (...args) => {
      track(name, args);
      const fn = handlers.get(name);
      if (!fn) throw Object.assign(new Error(`unscripted ${name}`), { code: 'test_unscripted' });
      return fn(...args);
    };
  }
  const wallet = {
    async request(req, opts) {
      if (req.method === 'sign') {
        signs.push(req.params[0]);
        return { success: true, data: { signature: `SIG-${signs.length}` } };
      }
      if (req.method === 'sendTransaction') {
        sends.push({ req, opts });
        return { success: true, data: { hash: PAY_HASH } };
      }
      return { success: false, error: { code: 'unsupported' } };
    },
  };
  const buyer = {
    service, wallet, calls, signs, sends, accountId: ACCOUNT, walletAddress: WALLET,
    soleRetainedPurchase: () => ({ accountId: ACCOUNT, operationId: RETAINED_ID, token: 'tok-saved' }),
    on(name, fn) { handlers.set(name, fn); return buyer; },
    count: (name) => calls.filter((c) => c.name === name).length,
  };
  if (getOperation) buyer.cancelUnissuedPayment = () => service.cancel({ accountId: ACCOUNT, operationId: RETAINED_ID });
  // Default happy handlers for advancing from any stage to delivery.
  buyer.on('agreementBeginRequest', () => ({ operation: op('agreement_pending', { stage: 'identity' }), message: 'MSG-begin' }));
  buyer.on('agreementBeginAccept', () => ({ operation: op('agreement_pending', { stage: 'identity', sessionBegin: { claim: 'claim-1', scope: { a: 1 }, body: { scope: { a: 1 } } } }) }));
  buyer.on('agreementIdentity', () => ({ operation: op('agreement_pending', { stage: 'identity', sessionBegin: { claim: 'claim-1' } }), delegation: { message: 'MSG-del' } }));
  buyer.on('agreementDelegation', () => ({ operation: op('agreement_pending', { stage: 'identity', sessionBegin: { claim: 'claim-1' }, sessionDelegation: { signature: 'SAVED-DEL' }, identity: { message: 'MSG-id' }, challenge: { sessionNonce: 'n1' } }), message: 'MSG-id' }));
  buyer.on('agreementIdentityAccept', () => ({ operation: op('agreement_pending', { stage: 'identity' }) }));
  buyer.on('agreementContextAccept', () => ({ operation: op('agreement_pending', { stage: 'identity' }) }));
  buyer.on('agreementPlan', () => ({ operation: op('agreement_pending', { stage: 'agreement-signing', planned: {} }), request: { agreementMessage: 'MSG-agree', anchorMessage: null } }));
  buyer.on('agreementSubmit', () => ({ operation: op('awaiting_approval', { stage: 'seller-committed', agreement: { anchorReceipt: { transactionRef: { value: CREATE_HASH } } } }) }));
  buyer.on('protocolRecheck', () => ({ operation: op('awaiting_approval', { stage: 'seller-committed', agreement: { anchorReceipt: { transactionRef: { value: CREATE_HASH } } } }) }));
  buyer.on('issueApprovalChallenge', () => ({ challengeId: 'ch-1', message: 'MSG-approve' }));
  buyer.on('approve', () => ({ operation: op('payment_handoff', { stage: 'seller-committed' }), payload: { content: { amount: '2500000000' } } }));
  buyer.on('prepareHandoff', () => ({ operation: op('payment_handoff', { stage: 'seller-committed' }), payload: { content: { amount: '2500000000' } } }));
  buyer.on('nativePaymentLane', () => ({ record: { stage: 'broadcast-accepted', hash: CREATE_HASH, nonce: 1 } }));
  buyer.on('reportWalletResult', () => ({ operation: op('broadcast_reported', { stage: 'seller-committed' }) }));
  buyer.on('verifyDeal', () => ({ operation: op('settled_verified', { stage: 'delivered' }), verification: { outcome: 'verified', txHash: PAY_HASH } }));
  return buyer;
}

async function runResume(buyer, operation, { c = clock(), tokenWindowEnd = c.now() + 600_000 } = {}) {
  const latch = createRunLatch();
  const record = createRunRecord('2026-11-01T12:01:00.000Z');
  const passive = passiveService();
  const retained = { accountId: ACCOUNT, operationId: RETAINED_ID, token: 'tok-saved', operation };
  await resumePurchase({ buyer, passiveReadback: { service: passive }, latch, record, selection: SELECTION, clock: c, retained, tokenWindowEnd });
  return { record, latch, passive };
}

test('acquireRunLock refuses a second simultaneous holder with state_dir_busy and allows reacquisition after release', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = await acquireRunLock(dir);
  await assert.rejects(() => acquireRunLock(dir), { code: 'state_dir_busy' });
  first.release();
  first.release();
  const second = await acquireRunLock(dir);
  second.release();
});

test('classifySavedPurchase distinguishes ended, open and unsupported states', () => {
  assert.equal(classifySavedPurchase(op('settled_verified', { stage: 'delivered' })).code, 'purchase_already_delivered');
  assert.equal(classifySavedPurchase(op('settled_verified', { stage: 'delivery-ready' })).code, 'purchase_already_delivered');
  assert.equal(classifySavedPurchase(op('settled_verified', { stage: 'payment-evidenced' })).state, 'open');
  assert.equal(classifySavedPurchase(op('cancelled', {})).code, 'purchase_cancelled');
  assert.equal(classifySavedPurchase(op('expired', {})).code, 'purchase_expired');
  for (const status of ['agreement_rejected', 'payment_failed', 'payment_mismatch', 'terms_changed', 'superseded']) {
    assert.equal(classifySavedPurchase(op(status, {})).code, 'purchase_refused');
  }
  for (const status of ['agreement_pending', 'awaiting_approval', 'approved', 'payment_handoff', 'payment_uncertain', 'broadcast_reported']) {
    assert.equal(classifySavedPurchase(op(status, { stage: 'identity' })).state, 'open');
  }
  assert.equal(classifySavedPurchase(op('publication_handoff', {})).state, 'unsupported');
});

test('checkResumeMatch and checkResumeListingMatch refuse naming each differing field', () => {
  const base = op('agreement_pending', { stage: 'identity' });
  checkResumeMatch({ operation: base, selection: SELECTION, buyerAddress: WALLET, feeCeilingOs: '5000000000' });
  const cases = [
    ['listingId', { selection: { ...SELECTION, listingId: 'other' } }],
    ['listingVersion', { selection: { ...SELECTION, version: 4 } }],
    ['seller', { selection: { ...SELECTION, seller: 'did:demos:agent:other' } }],
    ['buyerAddress', { buyerAddress: 'OTHER-wallet' }],
    ['price', { feeCeilingOs: '100' }],
  ];
  for (const [field, override] of cases) {
    assert.throws(
      () => checkResumeMatch({ operation: base, selection: SELECTION, buyerAddress: WALLET, feeCeilingOs: '5000000000', ...override }),
      (error) => error.code === 'resume_selector_mismatch' && error.field === field && formatMismatchMessage(field).includes(field),
    );
  }
  const verified = { listingId: 'TEST-listing', version: 3, contentHash: LISTING_HASH, seller: SELECTION.seller, payee: 'TEST-payee', price: { amountOs: '2500000000' } };
  checkResumeListingMatch({ operation: base, verified });
  assert.throws(() => checkResumeListingMatch({ operation: base, verified: { ...verified, price: { amountOs: '9999999999' } } }), { code: 'resume_selector_mismatch', field: 'price' });
  assert.throws(() => checkResumeListingMatch({ operation: base, verified: { ...verified, contentHash: '0'.repeat(64) } }), { code: 'resume_selector_mismatch', field: 'listing' });
});

test('computeTokenWindowEnd keeps the original 14-minute window from terms.preparedAt', () => {
  const c = clock({ start: 1_000 });
  const preparedMs = Date.parse(TERMS.preparedAt);
  const open = computeTokenWindowEnd(op('agreement_pending', {}), { clock: c, now: () => preparedMs + 60_000 });
  assert.equal(open.remainingMs, 780_000);
  assert.equal(open.tokenWindowEnd, 781_000);
  const elapsed = computeTokenWindowEnd(op('agreement_pending', {}), { clock: c, now: () => preparedMs + 840_000 });
  assert.equal(elapsed.remainingMs, 0);
  assert.equal(elapsed.tokenWindowEnd, 1_000);
  assert.throws(() => computeTokenWindowEnd(op('agreement_pending', {}, { ...TERMS, preparedAt: 'bad' }), { clock: c, now: () => preparedMs }), { code: 'buyer_readback_window_invalid' });
});

test('resume from prepared continues without calling prepare', async () => {
  const buyer = makeBuyer();
  const { record } = await runResume(buyer, op('agreement_pending', { stage: 'identity' }));
  assert.equal(record.success, true);
  assert.equal(buyer.count('prepare'), 0);
  assert.equal(buyer.count('agreementBeginRequest'), 1);
  assert.equal(buyer.count('agreementSubmit'), 1);
  assert.equal(buyer.sends.length, 1);
});

test('resume from identity reuses saved begin, delegation and presentation signatures without re-signing', async () => {
  // Saved begin proof
  const b1 = makeBuyer();
  const r1 = await runResume(b1, op('agreement_pending', { stage: 'identity', sessionBegin: { body: { buyerProof: { signature: 'SAVED-BEGIN' } } } }));
  assert.equal(r1.record.success, true);
  assert.equal(b1.count('agreementBeginRequest'), 0);
  assert.equal(b1.count('agreementBeginAccept'), 1);
  assert.equal(b1.calls.find((c) => c.name === 'agreementBeginAccept').args[0].buyerProofSignature, 'SAVED-BEGIN');
  assert.equal(b1.signs.includes('MSG-begin'), false);

  // Saved delegation signature with missing identity/challenge
  const b2 = makeBuyer();
  const r2 = await runResume(b2, op('agreement_pending', { stage: 'identity', sessionBegin: { claim: 'claim-1' }, sessionDelegation: { signature: 'SAVED-DEL' } }));
  assert.equal(r2.record.success, true);
  assert.equal(b2.count('agreementIdentity'), 0);
  assert.equal(b2.count('agreementDelegation'), 1);
  assert.equal(b2.calls.find((c) => c.name === 'agreementDelegation').args[0].delegationSignature, 'SAVED-DEL');
  assert.equal(b2.signs.includes('MSG-del'), false);

  // Saved presentation signature with missing contextChallenge
  const b3 = makeBuyer();
  const r3 = await runResume(b3, op('agreement_pending', {
    stage: 'identity',
    sessionBegin: { claim: 'claim-1', scope: { a: 1 }, body: { scope: { a: 1 } } },
    sessionDelegation: { signature: 'SAVED-DEL' },
    identity: { message: 'MSG-id' },
    challenge: { sessionNonce: 'n1' },
    buyerBundle: { sessionNonce: 'n1', presentation: { signatures: [{ signature: 'SAVED-PRES' }] } },
  }));
  assert.equal(r3.record.success, true);
  assert.equal(b3.calls.find((c) => c.name === 'agreementIdentityAccept').args[0].presentationSignature, 'SAVED-PRES');
  assert.equal(b3.calls.find((c) => c.name === 'agreementPlan').args[0].signature, 'SAVED-PRES');
  assert.equal(b3.signs.includes('MSG-id'), false);
});

test('resume with a saved Agreement signature never re-signs or re-submits and rechecks immediately', async () => {
  for (const stage of ['agreement-signing', 'agreement-anchored']) {
    const buyer = makeBuyer();
    const saved = op('agreement_pending', { stage, planned: {}, signatures: { agreement: 'SAVED-AGREE' } });
    const { record } = await runResume(buyer, saved);
    assert.equal(record.success, true);
    assert.equal(buyer.count('prepare'), 0);
    assert.equal(buyer.count('agreementPlan'), 0);
    assert.equal(buyer.count('agreementSubmit'), 0);
    assert.equal(buyer.count('protocolRecheck'), 1);
    assert.deepEqual(buyer.signs, ['MSG-approve']);
    assert.equal(buyer.sends.length, 1);
  }
});

test('resume from agreement-signing without a saved signature re-plans and signs Agreement once', async () => {
  const buyer = makeBuyer();
  const saved = op('agreement_pending', {
    stage: 'agreement-signing',
    planned: {},
    buyerBundle: { sessionNonce: 'n1', presentation: { signatures: [{ signature: 'SAVED-PRES' }] } },
  });
  const { record } = await runResume(buyer, saved);
  assert.equal(record.success, true);
  assert.equal(buyer.count('agreementPlan'), 1);
  assert.equal(buyer.count('agreementSubmit'), 1);
  assert.deepEqual(buyer.signs, ['MSG-agree', 'MSG-approve']);
});

test('resume from seller-committed asks approval and from approved skips re-approval', async () => {
  const committed = makeBuyer();
  const rCommitted = await runResume(committed, op('awaiting_approval', { stage: 'seller-committed' }));
  assert.equal(rCommitted.record.success, true);
  assert.equal(committed.count('issueApprovalChallenge'), 1);
  assert.equal(committed.count('approve'), 1);
  assert.equal(committed.count('nativePaymentLane'), 1);
  assert.equal(committed.sends.length, 1);

  const approved = makeBuyer();
  const rApproved = await runResume(approved, op('approved', { stage: 'seller-committed' }));
  assert.equal(rApproved.record.success, true);
  assert.equal(approved.count('issueApprovalChallenge'), 0);
  assert.equal(approved.count('approve'), 0);
  assert.equal(approved.count('prepareHandoff'), 1);
  assert.deepEqual(approved.calls.filter(call => call.name === 'nativePaymentLane').map(call => call.args[0]),
    [{ operationId: RETAINED_ID, token: 'tok-saved', key: JSON.stringify(['testnet', 'TEST-chain', WALLET]) }]);
  assert.equal(approved.sends.length, 1);

  const alreadyIssued = makeBuyer();
  alreadyIssued.on('prepareHandoff', () => ({ operation: op('payment_handoff', { stage: 'seller-committed' }), payload: null, refused: 'native_payment_already_issued' }));
  alreadyIssued.on('protocolRecheck', () => ({ operation: op('settled_verified', { stage: 'delivered' }), verification: { outcome: 'verified', txHash: PAY_HASH } }));
  const rIssued = await runResume(alreadyIssued, op('approved', { stage: 'seller-committed' }));
  assert.equal(rIssued.record.success, true);
  assert.equal(alreadyIssued.count('nativePaymentLane'), 0);
  assert.equal(alreadyIssued.sends.length, 0);
  assert.equal(alreadyIssued.count('protocolRecheck'), 1);
});

test('resume from payment_handoff or payment_uncertain never calls the wallet and stops unknown when unproven', async () => {
  for (const status of ['payment_handoff', 'payment_uncertain']) {
    // Recovered and delivered via protocolRecheck
    const recovered = makeBuyer();
    recovered.on('protocolRecheck', () => ({ operation: op('settled_verified', { stage: 'delivered' }), verification: { outcome: 'verified', txHash: PAY_HASH } }));
    const rOk = await runResume(recovered, op(status, { stage: 'seller-committed' }));
    assert.equal(rOk.record.success, true);
    assert.equal(recovered.sends.length, 0);
    assert.equal(recovered.signs.length, 0);
    assert.equal(recovered.count('nativePaymentLane'), 0);
    assert.equal(recovered.count('prepareHandoff'), 0);
    assert.equal(recovered.count('approve'), 0);
    assert.equal(recovered.count('protocolRecheck'), 1);
    assert.deepEqual(rOk.record.transactions, [{ step: 'payment-report', hash: PAY_HASH }]);

    // Still unproven (no_transaction_reported) -> unknown, no payment
    const saved = op(status, { stage: 'seller-committed' });
    const unproven = makeBuyer(() => saved);
    unproven.on('protocolRecheck', () => ({ operation: saved, verification: { outcome: 'no_transaction_reported' } }));
    const rUnknown = await runResume(unproven, op(status, { stage: 'seller-committed' }));
    assert.equal(rUnknown.record.success, false);
    assert.equal(unproven.sends.length, 0);
    assert.equal(unproven.signs.length, 0);
    assert.equal(unproven.count('cancel'), 1);
    assert.deepEqual(rUnknown.record.stop, { reason: 'unknown-outcome', code: 'payment_recovery_uncertain' });

    // Throws payment_recovery_uncertain -> unknown, no payment
    const threw = makeBuyer();
    threw.on('protocolRecheck', () => { throw Object.assign(new Error('uncertain'), { code: 'payment_recovery_uncertain' }); });
    const rThrew = await runResume(threw, op(status, { stage: 'seller-committed' }));
    assert.equal(rThrew.record.success, false);
    assert.equal(threw.sends.length, 0);
    assert.deepEqual(rThrew.record.stop, { reason: 'unknown-outcome', code: 'payment_recovery_uncertain' });
  }
});

test('a payment found during cancellation continues to delivery under the same account', async () => {
  for (const result of ['verified', 'selection_unbound', 'broadcast_reported']) {
    const buyer = makeBuyer(), saved = op('payment_uncertain', { stage: 'seller-committed' });
    const paid = { operation: { ...saved, status: 'settled_verified' }, verification: { outcome: 'verified', txHash: PAY_HASH } };
    const calls = [];
    buyer.on('protocolRecheck', () => ({ operation: saved }));
    buyer.service.cancel = async request => {
      calls.push(['cancel', request]);
      if (result === 'selection_unbound') throw Object.assign(new Error(), { code: result });
      if (result === 'broadcast_reported') return { cancelled: false, operation: { ...saved, status: result } };
      return { ...paid, cancelled: false };
    };
    buyer.cancelUnissuedPayment = () => buyer.service.cancel({ accountId: ACCOUNT, operationId: RETAINED_ID });
    buyer.service.settleRetainedPayment = async request => { calls.push(['settle', request]); return paid; };
    const { record } = await runResume(buyer, saved);
    const request = { accountId: ACCOUNT, operationId: RETAINED_ID };
    assert.deepEqual(calls, [['cancel', request], ...(result === 'selection_unbound' ? [['settle', request]] : [])]);
    assert.equal(record.success, true, JSON.stringify(record.steps));
    assert.deepEqual(record.transactions, [{ step: 'payment-report', hash: PAY_HASH }]);
    assert.equal(buyer.count('verifyDeal'), 1);
    assert.equal(buyer.sends.length + buyer.signs.length + buyer.count('reportWalletResult'), 0);
  }
});

test('resume from broadcast_reported and settled_verified completes delivery without touching the wallet', async () => {
  const saved = op('broadcast_reported', { stage: 'payment-observed' });
  const reported = makeBuyer(() => saved);
  reported.on('protocolRecheck', () => ({ operation: saved }));
  const r1 = await runResume(reported, op('broadcast_reported', { stage: 'seller-committed' }));
  assert.equal(r1.record.success, true);
  assert.equal(reported.sends.length, 0);
  assert.equal(reported.signs.length, 0);
  assert.equal(reported.count('protocolRecheck'), 1);
  assert.equal(reported.count('cancel'), 0);
  assert.equal(reported.count('verifyDeal'), 1);

  const settled = makeBuyer();
  const r2 = await runResume(settled, op('settled_verified', { stage: 'payment-evidenced' }));
  assert.equal(r2.record.success, true);
  assert.equal(settled.sends.length, 0);
  assert.equal(settled.signs.length, 0);
  assert.equal(settled.count('protocolRecheck'), 0);
  assert.equal(settled.count('verifyDeal'), 1);
});

test('resume with an elapsed token window makes zero token-authenticated calls', async () => {
  const buyer = makeBuyer(), c = clock({ start: 5_000 });
  const { record, passive } = await runResume(buyer, op('agreement_pending', { stage: 'identity' }), { c, tokenWindowEnd: 5_000 });
  assert.equal(record.success, false);
  assert.equal(buyer.calls.length, 0);
  assert.equal(buyer.signs.length, 0);
  assert.equal(buyer.sends.length, 0);
  assert.equal(passive.calls.length, 0);
  assert.deepEqual(record.stop, { reason: 'unknown-outcome', code: 'token_window_elapsed' });
});

test('a late resume reads a handed-out payment back for the account, never with the token or the wallet, and stays unknown when unproven', async () => {
  const late = async (buyer, operation) => {
    const latch = createRunLatch(), record = createRunRecord('2026-11-01T12:20:00.000Z'), c = clock();
    await resumePurchase({ buyer, passiveReadback: { service: passiveService() }, latch, record, selection: SELECTION, clock: c, late: true,
      retained: { accountId: ACCOUNT, operationId: RETAINED_ID, token: 'tok-ended', operation }, tokenWindowEnd: c.now() + 840_000 });
    assert.equal(buyer.sends.length + buyer.signs.length + buyer.count('protocolRecheck') + buyer.count('reportWalletResult'), 0);
    return record;
  };
  for (const status of ['payment_handoff', 'payment_uncertain', 'broadcast_reported']) {
    const paid = makeBuyer(), asked = [];
    paid.service.settleRetainedPayment = async (request) => { asked.push(request); return { operation: op('settled_verified', { stage: 'seller-committed' }), verification: { outcome: 'verified', txHash: PAY_HASH } }; };
    paid.service.verifyDealPassive = async () => ({ status: 'verified' });
    const record = await late(paid, op(status, { stage: 'seller-committed' }));
    assert.equal(record.success, true, JSON.stringify(record.steps));
    assert.deepEqual(asked, [{ accountId: ACCOUNT, operationId: RETAINED_ID }]);
    assert.equal(paid.count('verifyDeal'), 1, 'the settled payment is reported to the seller through the active read');
    assert.equal('token' in paid.calls.find((call) => call.name === 'verifyDeal').args[0], false);
    assert.deepEqual(record.transactions, [{ step: 'payment-report', hash: PAY_HASH }]);
  }
  const unproven = makeBuyer(), saved = op('payment_handoff', { stage: 'seller-committed' });
  unproven.service.settleRetainedPayment = async () => ({ operation: saved, verification: { outcome: 'chain_unavailable' } });
  unproven.service.verifyDealPassive = async () => ({ status: 'unavailable' });
  assert.deepEqual((await late(unproven, saved)).stop, { reason: 'unknown-outcome', code: 'payment_recovery_uncertain' });
  const unavailable = makeBuyer();
  unavailable.service.verifyDealPassive = async () => ({ status: 'unavailable' });
  const failed = await late(unavailable, op('settled_verified', { stage: 'seller-committed' }));
  assert.equal(failed.success, false);
  assert.deepEqual(failed.stop, { reason: 'unknown-outcome', code: 'payment_read_unverified', action: 'readback_same_state_dir_before_new_buy' });
  await assert.rejects(async () => late(makeBuyer(), op('approved', { stage: 'seller-committed' })), TypeError);
});

test('late recovery lifts only the original paid host stop once, including after settlement', async () => {
  for (const status of ['payment_handoff', 'settled_verified']) {
    for (const cause of status === 'payment_handoff' ? ['writes_stopped', 'seller_refused', 'changed'] : ['writes_stopped', 'seller_refused']) {
      const buyer = makeBuyer(), lifted = [], c = clock(), record = createRunRecord('2026-11-01T12:20:00.000Z');
      const sellerSuspension = { id: 'saved', cause: cause === 'changed' ? 'writes_stopped' : cause };
      const operation = op(status, { stage: 'seller-committed', sellerSuspension });
      buyer.service.settleRetainedPayment = async () => ({ operation: op('settled_verified', { stage: 'payment-observed',
        sellerSuspension: cause === 'changed' ? { ...sellerSuspension, id: 'other' } : sellerSuspension }), verification: { outcome: 'verified' } });
      buyer.resumePaidHostStop = async (id) => {
        lifted.push(id);
        return { operation: op('settled_verified', { stage: 'payment-observed' }) };
      };
      buyer.service.verifyDealPassive = async () => ({ status: 'verified' });
      await resumePurchase({ buyer, latch: createRunLatch(), record, selection: SELECTION, clock: c, late: true,
        retained: { accountId: ACCOUNT, operationId: RETAINED_ID, token: 'tok-ended', operation }, tokenWindowEnd: c.now() + 840_000 });
      const expected = cause === 'writes_stopped';
      assert.deepEqual(lifted, expected ? ['saved'] : []);
      assert.equal(record.success, expected);
      if (!expected) assert.equal(record.stop.code, 'purchase_suspended');
      assert.equal(buyer.sends.length + buyer.signs.length + buyer.count('protocolRecheck') + buyer.count('reportWalletResult'), 0);
    }
  }
});

test('a refused readback of a resumed payment stays an unknown outcome', async () => {
  const buyer = makeBuyer();
  buyer.on('protocolRecheck', () => { throw Object.assign(new Error('TEST'), { code: 'profile_not_admitted' }); });
  const { record } = await runResume(buyer, op('payment_handoff', { stage: 'seller-committed' }));
  assert.deepEqual(record.stop, { reason: 'unknown-outcome', code: 'profile_not_admitted' });
});

test('assertNoUnresolvedPayment refuses only beside a payment that may have been sent or a store it cannot read', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dacs-beside-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const neighbour = join(root, 'first'), database = join(neighbour, 'purchases.sqlite'), next = join(root, 'next');
  await mkdir(neighbour);
  await writeFile(join(root, 'policy.json'), '{}');
  await assertNoUnresolvedPayment(next);
  const db = new DatabaseSync(database);
  t.after(() => { if (db.isOpen) db.close(); });
  db.exec('CREATE TABLE accounts (id TEXT)');
  await assertNoUnresolvedPayment(next);
  db.exec("CREATE TABLE operations (kind TEXT, status TEXT); INSERT INTO operations VALUES ('purchase', 'approved')");
  for (const [status, refused] of [['approved', false], ['payment_handoff', true], ['payment_uncertain', true], ['broadcast_reported', true],
    ['settled_verified', false], ['cancelled', false], ['payment_failed', false], ['expired', false]]) {
    db.prepare('UPDATE operations SET status = ?').run(status);
    if (refused) await assert.rejects(assertNoUnresolvedPayment(`${next}/`), (error) => error.code === 'unresolved_payment' && error.message.includes('"first"'), status);
    else await assertNoUnresolvedPayment(next);
  }
  db.close();
  await writeFile(database, 'not a database, and longer than one header of a hundred bytes'.repeat(4));
  await assert.rejects(assertNoUnresolvedPayment(next), { code: 'unresolved_payment' });
});

test('formatMismatchMessage scopes statements to the current start and names readback for paid statuses', () => {
  for (const status of ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified']) {
    const open = formatMismatchMessage('listingId', { status });
    assert.match(open, /This start requested and paid nothing\./);
    assert.match(open, /payment may already have been sent/i);
    assert.match(open, /readback/i);
    const expired = formatMismatchMessage('listingId', { status, windowElapsed: true });
    assert.match(expired, /can no longer read/i);
    assert.match(expired, /passive command.*Run buy.*same --state-dir.*verified payment/i);
    assert.doesNotMatch(expired, /run readback/i);
  }
  for (const status of ['payment_failed', 'payment_mismatch', 'superseded']) {
    assert.match(formatMismatchMessage('listingId', { status }), /This start requested and paid nothing\. A payment was handed out for it; check the wallet's payments/);
  }
  const unpaid = formatMismatchMessage('seller', { status: 'agreement_pending' });
  assert.equal(unpaid, 'The saved purchase differs on: seller. This start requested and paid nothing.');
  const afterListing = formatMismatchMessage('listing', { status: 'agreement_pending', requested: true });
  assert.equal(afterListing, 'The saved purchase differs on: listing. This start paid nothing.');
  assert.doesNotMatch(afterListing, /requested/i);
  const unknown = formatMismatchMessage('policy');
  assert.match(unknown, /This start requested and paid nothing\./);
  assert.match(unknown, /wallet's payments/i);
  assert.match(classifySavedPurchase(op('publication_handoff', {})).message, /this start signed and paid nothing/i);
});

test('resume passes resumeSuspensionId once per start for host-stop causes at agreement_pending and settled_verified', async () => {
  for (const cause of HOST_STOP_SUSPENSION_CAUSES) {
    const buyer = makeBuyer();
    const recheckArgs = [];
    buyer.on('protocolRecheck', (args) => {
      recheckArgs.push(args);
      if (recheckArgs.length === 1) return { operation: op('agreement_pending', { stage: 'agreement-anchored' }) };
      return { operation: op('awaiting_approval', { stage: 'seller-committed', agreement: { anchorReceipt: { transactionRef: { value: CREATE_HASH } } } }) };
    });
    const saved = op('agreement_pending', { stage: 'agreement-anchored', signatures: { agreement: 'SAVED' }, sellerSuspension: { id: `susp_${cause}`, cause } });
    const { record } = await runResume(buyer, saved);
    assert.equal(record.success, true, `${cause}: ${JSON.stringify(record.steps)}`);
    assert.equal(recheckArgs.length, 2);
    assert.equal(recheckArgs[0].resumeSuspensionId, `susp_${cause}`);
    assert.equal(recheckArgs[1].resumeSuspensionId, undefined);
    assert.equal(buyer.sends.length, 1);
  }

  const settled = makeBuyer();
  const settledArgs = [];
  settled.on('protocolRecheck', (args) => {
    settledArgs.push(args);
    return { operation: op('settled_verified', { stage: 'payment-evidenced' }) };
  });
  const savedSettled = op('settled_verified', { stage: 'payment-evidenced', sellerSuspension: { id: 'susp_settled', cause: 'writes_stopped' } });
  const rSettled = await runResume(settled, savedSettled);
  assert.equal(rSettled.record.success, true);
  assert.equal(settledArgs.length, 1);
  assert.equal(settledArgs[0].resumeSuspensionId, 'susp_settled');
  assert.equal(settled.sends.length, 0);
  assert.equal(settled.signs.length, 0);
});

test('resume never lifts a non-host suspension and stops with purchase_suspended without continue_same_command', async () => {
  for (const suspension of [
    { id: 'susp_1', cause: 'seller_stopped' },
    { id: 'susp_2', cause: 'explicit_resume_required' },
    { id: 'susp_3', cause: 'operation_suspended' },
    { id: 'susp_4', cause: 'profile_not_admitted' },
    { id: 'susp_5' },
    { id: '', cause: 'writes_stopped' },
  ]) {
    const saved = op('agreement_pending', { stage: 'agreement-anchored', signatures: { agreement: 'SAVED' }, sellerSuspension: suspension });
    const classified = classifySavedPurchase(saved);
    assert.equal(classified.code, 'purchase_suspended');
    assert.equal(classified.message, PURCHASE_SUSPENDED_MESSAGE);
    assert.doesNotMatch(classified.message, /same command continues/i);

    const buyer = makeBuyer();
    const { record } = await runResume(buyer, saved);
    assert.equal(record.success, false);
    assert.equal(buyer.count('protocolRecheck'), 0);
    assert.equal(buyer.sends.length, 0);
    assert.deepEqual(record.stop, { reason: 'refused', code: 'purchase_suspended' });
  }
});

test('a host-stop suspension that remains set after one resume attempt stops with purchase_suspended', async () => {
  const buyer = makeBuyer();
  const calls = [];
  buyer.on('protocolRecheck', (args) => {
    calls.push(args);
    return { operation: op('agreement_pending', { stage: 'agreement-anchored', signatures: { agreement: 'SAVED' }, sellerSuspension: { id: 'susp_h', cause: 'writes_stopped' } }) };
  });
  const saved = op('agreement_pending', { stage: 'agreement-anchored', signatures: { agreement: 'SAVED' }, sellerSuspension: { id: 'susp_h', cause: 'writes_stopped' } });
  const { record } = await runResume(buyer, saved);
  assert.equal(record.success, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].resumeSuspensionId, 'susp_h');
  assert.deepEqual(record.stop, { reason: 'refused', code: 'purchase_suspended' });
});

test('formatTokenWindowElapsedMessage reports unreadable window, payment state and wallet check without advising readback', async (t) => {
  assert.match(formatTokenWindowElapsedMessage({ status: 'payment_handoff' }), /passive command.*Run buy.*same --state-dir.*verified payment/i);
  assert.doesNotMatch(formatTokenWindowElapsedMessage({ status: 'approved' }), /Run buy/i);
  for (const status of ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified', 'payment_failed', 'payment_mismatch', 'superseded']) {
    const msg = formatTokenWindowElapsedMessage({ status });
    assert.match(msg, /can no longer read/i);
    assert.match(msg, /A payment was handed out/);
    assert.match(msg, /wallet's payments/i);
    assert.doesNotMatch(msg, /readback/i);
  }
  // The note beside the keystore that knows the order and no payment of it.
  const root = await mkdtemp(join(tmpdir(), 'elapsed-message-')), wallet = '0x' + 'a'.repeat(64), noted = { id: 'order', stateDir: root, keystore: join(root, 'key'), wallet };
  t.after(() => rm(root, { recursive: true, force: true }));
  const guard = await acquirePaymentGuard({ ...noted, stateDir: join(root, 'state'), intent: { accountId: `local:${wallet}`, terms: { buyer: { wallet }, seller: { claim: 'seller' }, listing: { listingId: 'item' } } } });
  guard.reserve('order');
  guard.release();
  for (const status of ['agreement_pending', 'awaiting_approval', 'approved', 'expired', 'agreement_rejected']) {
    const msg = formatTokenWindowElapsedMessage({ status, ...noted });
    assert.match(msg, /can no longer read/i);
    assert.match(msg, /No payment was handed out/);
    assert.match(formatTokenWindowElapsedMessage({ status }), /\. It is not known whether anything was paid\. Check the wallet's payments/);
    assert.match(msg, /wallet's payments/i);
    assert.doesNotMatch(msg, /readback/i);
  }
  const unknown = formatTokenWindowElapsedMessage();
  assert.match(unknown, /can no longer read/i);
  assert.match(unknown, /could not be determined/i);
  assert.match(unknown, /wallet's payments/i);
  assert.doesNotMatch(unknown, /readback/i);
});

test('resume with a saved Agreement signature calls protocolRecheck without waiting 5 seconds', async () => {
  const delays = [];
  let recheckSawTimer = null;
  const manualClock = {
    now: () => 5_000,
    setTimer(_fire, ms) { delays.push(ms); return delays.length; },
    clearTimer() {},
  };
  const buyer = makeBuyer();
  buyer.on('protocolRecheck', () => {
    recheckSawTimer = delays.includes(5_000);
    return { operation: op('awaiting_approval', { stage: 'seller-committed', agreement: { anchorReceipt: { transactionRef: { value: CREATE_HASH } } } }) };
  });
  const saved = op('agreement_pending', { stage: 'agreement-anchored', planned: {}, signatures: { agreement: 'SAVED-AGREE' } });
  const { record } = await runResume(buyer, saved, { c: manualClock, tokenWindowEnd: 605_000 });
  assert.equal(record.success, true);
  assert.equal(recheckSawTimer, false);
  assert.equal(buyer.count('protocolRecheck'), 1);
});

test('acquireRunLock refuses a second real process and frees the lock after exit or SIGKILL', async (t) => {
  const { spawn } = await import('node:child_process');
  const dir = await mkdtemp(join(tmpdir(), 'dacs-lock-proc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockUrl = new URL('../../scripts/testnet-buy/resume.mjs', import.meta.url).href;
  const holdCode = `import { acquireRunLock } from ${JSON.stringify(lockUrl)}; const lock = await acquireRunLock(${JSON.stringify(dir)}); process.stdout.write('LOCKED\\n'); setInterval(() => {}, 10_000);`;
  const tryCode = `import { acquireRunLock } from ${JSON.stringify(lockUrl)}; try { const lock = await acquireRunLock(${JSON.stringify(dir)}); lock.release(); process.stdout.write('ACQUIRED\\n'); } catch (e) { process.stdout.write(String(e?.code) + '\\n'); process.exit(1); }`;

  const holder = spawn(process.execPath, ['--input-type=module', '-e', holdCode], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { try { holder.kill('SIGKILL'); } catch { /* already gone */ } });
  await new Promise((resolve, reject) => {
    holder.stdout.on('data', (chunk) => { if (String(chunk).includes('LOCKED')) resolve(); });
    holder.once('exit', (code) => reject(new Error(`holder exited early: ${code}`)));
  });

  const second = await new Promise((resolve) => {
    let out = '';
    const child = spawn(process.execPath, ['--input-type=module', '-e', tryCode], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => { out += String(chunk); });
    child.once('exit', (code) => resolve({ code, out: out.trim() }));
  });
  assert.equal(second.code, 1);
  assert.equal(second.out, 'state_dir_busy');

  holder.kill('SIGKILL');
  await new Promise((resolve) => holder.once('exit', resolve));

  const third = await new Promise((resolve) => {
    let out = '';
    const child = spawn(process.execPath, ['--input-type=module', '-e', tryCode], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => { out += String(chunk); });
    child.once('exit', (code) => resolve({ code, out: out.trim() }));
  });
  assert.equal(third.code, 0);
  assert.equal(third.out, 'ACQUIRED');
});

test('classifySavedPurchase cancelled message states an earlier transfer can still arrive', () => {
  const classified = classifySavedPurchase(op('cancelled', {}));
  assert.equal(classified.code, 'purchase_cancelled');
  assert.match(classified.message, /transfer sent earlier can still arrive/i);
  assert.match(classified.message, /wallet's payments/i);
});

test('resume keeps host-stop suspension id across non-liftable statuses and lifts it once at settled_verified', async () => {
  // Faithful model of purchases.mjs: protocolRecheck lifts sellerSuspension only at agreement_pending and settled_verified.
  const makeServiceModel = (initialOp, { settleOnRecheck = false, settleOnPoll = 1 } = {}) => {
    let state = structuredClone(initialOp);
    let pollCalls = 0;
    const recheckArgs = [];
    const buyer = makeBuyer(() => state);
    buyer.on('issueApprovalChallenge', () => ({ challengeId: 'ch-1', message: 'MSG-approve' }));
    buyer.on('approve', () => {
      state = { ...state, status: 'payment_handoff' };
      return { operation: structuredClone(state), payload: { content: { amount: '2500000000' } } };
    });
    buyer.on('prepareHandoff', () => {
      state = { ...state, status: 'payment_handoff' };
      return { operation: structuredClone(state), payload: { content: { amount: '2500000000' } } };
    });
    buyer.on('reportWalletResult', () => {
      state = { ...state, status: 'settled_verified', state: { protocol: { ...state.state.protocol, stage: 'payment-observed' } } };
      return { operation: structuredClone(state) };
    });
    buyer.on('protocolRecheck', (args) => {
      recheckArgs.push(args);
      if (settleOnRecheck && ['payment_handoff', 'payment_uncertain', 'broadcast_reported'].includes(state.status)) {
        state = { ...state, status: 'settled_verified', state: { protocol: { ...state.state.protocol, stage: 'payment-observed' } } };
      }
      if ((state.status === 'agreement_pending' || state.status === 'settled_verified')
        && args.resumeSuspensionId && state.state.protocol.sellerSuspension?.id === args.resumeSuspensionId) {
        const nextProto = { ...state.state.protocol };
        delete nextProto.sellerSuspension;
        if (state.status === 'settled_verified') nextProto.stage = 'delivered';
        state = { ...state, state: { protocol: nextProto } };
        return { operation: structuredClone(state), verification: { outcome: 'verified', txHash: PAY_HASH } };
      }
      return { operation: structuredClone(state), verification: { outcome: state.state.protocol.sellerSuspension ? 'readback_only' : 'verified', txHash: PAY_HASH } };
    });
    buyer.on('verifyDeal', () => {
      pollCalls += 1;
      if (state.status === 'broadcast_reported' && pollCalls >= settleOnPoll) {
        state = { ...state, status: 'settled_verified', state: { protocol: { ...state.state.protocol, stage: 'payment-observed' } } };
      }
      if (state.state.protocol.sellerSuspension) {
        return { operation: structuredClone(state), verification: { outcome: 'readback_only', reason: 'writes_stopped' } };
      }
      state = { ...state, status: 'settled_verified', state: { protocol: { ...state.state.protocol, stage: 'delivered' } } };
      return { operation: structuredClone(state), verification: { outcome: 'verified', txHash: PAY_HASH } };
    });
    return { buyer, recheckArgs, getState: () => state };
  };

  const cases = [
    { name: 'awaiting_approval', status: 'awaiting_approval', stage: 'seller-committed', approvals: 1, sends: 1, reports: 1, settleOnRecheck: false },
    { name: 'approved', status: 'approved', stage: 'seller-committed', approvals: 0, sends: 1, reports: 1, settleOnRecheck: false },
    { name: 'payment_handoff', status: 'payment_handoff', stage: 'seller-committed', approvals: 0, sends: 0, reports: 0, settleOnRecheck: true },
    { name: 'payment_uncertain', status: 'payment_uncertain', stage: 'seller-committed', approvals: 0, sends: 0, reports: 0, settleOnRecheck: true },
    { name: 'broadcast_reported_delayed', status: 'broadcast_reported', stage: 'seller-committed', approvals: 0, sends: 0, reports: 0, settleOnRecheck: false, settleOnPoll: 2 },
    { name: 'settled_verified', status: 'settled_verified', stage: 'payment-observed', approvals: 0, sends: 0, reports: 0, settleOnRecheck: false },
  ];

  for (const c of cases) {
    const suspId = `susp_${c.name}`;
    const initial = op(c.status, { stage: c.stage, sellerSuspension: { id: suspId, cause: 'writes_stopped' } });
    const model = makeServiceModel(initial, c);
    const { record } = await runResume(model.buyer, initial);
    assert.equal(record.success, true, `${c.name}: ${JSON.stringify(record.steps)}`);
    assert.equal(model.buyer.count('approve'), c.approvals, `${c.name} approvals`);
    assert.equal(model.buyer.sends.length, c.sends, `${c.name} sends`);
    assert.equal(model.buyer.count('reportWalletResult'), c.reports, `${c.name} reports`);
    assert.equal(model.buyer.count('cancel'), 0, `${c.name} cancellations`);
    if (c.settleOnPoll) {
      assert.equal(model.buyer.count('verifyDeal'), c.settleOnPoll);
      assert.equal(model.buyer.signs.length, 0);
    }
    assert.equal(model.recheckArgs.some((a) => a.resumeSuspensionId === suspId), true, `${c.name} passed lift id`);
    assert.equal(model.getState().state.protocol.sellerSuspension, undefined, `${c.name} suspension lifted`);
    assert.equal(model.getState().state.protocol.stage, 'delivered', `${c.name} delivered`);
  }

  // A suspension with any other cause is never lifted.
  for (const status of ['awaiting_approval', 'approved', 'payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified']) {
    const initial = op(status, { stage: 'seller-committed', sellerSuspension: { id: 'susp_other', cause: 'seller_stopped' } });
    const model = makeServiceModel(initial);
    const { record } = await runResume(model.buyer, initial);
    assert.equal(record.success, false, `non-host ${status} refused`);
    assert.equal(model.recheckArgs.length, 0, `non-host ${status} never rechecked`);
    assert.equal(model.buyer.sends.length, 0, `non-host ${status} never sent`);
    assert.deepEqual(record.stop, { reason: 'refused', code: 'purchase_suspended' });
  }
});

test('resume passes host-stop id to payment recovery, stops when identity lift stays suspended, and classifies non-host stop at settled_verified', async () => {
  // Payment recovery receives the host-stop id on the first protocolRecheck call.
  const recovery = makeBuyer();
  const seen = [];
  recovery.on('protocolRecheck', (args) => {
    seen.push(args.resumeSuspensionId);
    return { operation: op('settled_verified', { stage: 'delivered' }), verification: { outcome: 'verified', txHash: PAY_HASH } };
  });
  const recRun = await runResume(recovery, op('payment_handoff', { stage: 'seller-committed', sellerSuspension: { id: 'susp_pay', cause: 'writes_stopped' } }));
  assert.equal(recRun.record.success, true);
  assert.deepEqual(seen, ['susp_pay']);
  assert.equal(recovery.sends.length, 0);

  // Identity-stage host stop that stays set after protocolRecheck stops with purchase_suspended without continuing.
  const stuck = makeBuyer();
  const stuckCalls = [];
  stuck.on('protocolRecheck', (args) => {
    stuckCalls.push(args.resumeSuspensionId);
    return { operation: op('agreement_pending', { stage: 'identity', sellerSuspension: { id: 'susp_id', cause: 'writes_stopped' } }) };
  });
  const stuckRun = await runResume(stuck, op('agreement_pending', { stage: 'identity', sellerSuspension: { id: 'susp_id', cause: 'writes_stopped' } }));
  assert.equal(stuckRun.record.success, false);
  assert.deepEqual(stuckCalls, ['susp_id']);
  assert.equal(stuck.count('agreementBeginRequest'), 0);
  assert.equal(stuck.sends.length, 0);
  assert.deepEqual(stuckRun.record.stop, { reason: 'refused', code: 'purchase_suspended' });

  // Non-host suspension at settled_verified classifies as ended purchase_suspended.
  const nonHostSettled = classifySavedPurchase(op('settled_verified', { stage: 'payment-evidenced', sellerSuspension: { id: 'susp_nh', cause: 'seller_stopped' } }));
  assert.equal(nonHostSettled.state, 'ended');
  assert.equal(nonHostSettled.code, 'purchase_suspended');
  assert.equal(nonHostSettled.status, 'settled_verified');
});

test('without a directory entry only the retained paid order can use the original seller endpoint', () => {
  const { listingId, version, seller, publicEndpoint } = SELECTION;
  const listing = { listingId, listingVersion: version, seller: { publicEndpoint, identity: { presentedBy: seller } } };
  const terms = { ...TERMS, listing: { ...TERMS.listing, contentHash: contentHash(listing) }, protocol: { sellerAgent: publicEndpoint } };
  const order = { ...op('payment_handoff', { listing }, terms), termsHash: contentHash(terms) };
  const binder = createSelectionBinder({ selection: SELECTION }), commands = sellerCommandsResolver(binder);
  for (const invalid of [{ ...order, status: 'approved' }, { ...order, termsHash: LISTING_HASH },
    { ...order, state: { protocol: { listing: { ...listing, extra: true } } } }]) {
    assert.throws(() => binder.retainPaidSeller(invalid, { publicOrigin: publicEndpoint }), { code: 'selection_mismatch' });
  }
  assert.throws(() => binder.retainPaidSeller(order, { publicOrigin: 'https://other.example.com' }), { code: 'selection_mismatch' });
  binder.retainPaidSeller(order, { publicOrigin: publicEndpoint });
  assert.deepEqual(commands({ ...order, status: 'settled_verified' }), { endpoint: publicEndpoint });
  assert.throws(() => commands({ ...order, id: 'another' }), { code: 'selection_unbound' });
  assert.throws(() => commands({ ...order, status: 'approved' }), { code: 'selection_unbound' });
  assert.throws(() => binder.sellerEndpoint(seller), { code: 'selection_unbound' });
  assert.throws(() => binder.endpointProofFor(seller), { code: 'selection_unbound' });
});

test('restart consults the buyer even when the client could cancel directly', async () => {
  const operation = op('payment_uncertain', { stage: 'seller-committed' });
  for (const outcome of ['unproven', 'release', 'confirmed']) {
    const buyer = makeBuyer(), calls = [];
    buyer.on('protocolRecheck', () => ({ operation }));
    buyer.service.cancel = async () => {
      calls.push('cancel');
      return { operation: { ...operation, status: 'cancelled' }, cancelled: true, release: outcome === 'release' };
    };
    buyer.cancelUnissuedPayment = async () => {
      calls.push('check');
      return outcome === 'unproven' ? null : buyer.service.cancel();
    };
    const { record } = await runResume(buyer, operation);
    assert.deepEqual(calls, outcome === 'unproven' ? ['check'] : ['check', 'cancel']);
    assert.equal(record.stop.code, outcome === 'confirmed' ? 'purchase_cancelled' : 'payment_recovery_uncertain');
    assert.equal(buyer.sends.length + buyer.signs.length, 0);
  }
});

test('only a proven unissued handoff ends on restart, including after the token window', async () => {
  for (const late of [false, true]) {
    for (const proof of [false, true]) {
      const buyer = makeBuyer(), c = clock(), record = createRunRecord('2026-11-01T12:20:00.000Z');
      const operation = op('payment_handoff', { stage: 'seller-committed' });
      let checks = 0;
      buyer.on('protocolRecheck', () => ({ operation, verification: { outcome: 'no_transaction_reported' } }));
      buyer.service.settleRetainedPayment = async () => ({ operation, verification: { outcome: 'chain_unavailable' } });
      buyer.service.verifyDealPassive = async () => ({ status: 'unavailable' });
      buyer.cancelUnissuedPayment = async () => {
        checks += 1;
        return proof ? { cancelled: true, operation: { ...operation, status: 'cancelled' } } : null;
      };
      await resumePurchase({ buyer, latch: createRunLatch(), record, selection: SELECTION, clock: c, late, passiveReadback: { service: passiveService() },
        retained: { accountId: ACCOUNT, operationId: RETAINED_ID, token: 'tok-saved', operation }, tokenWindowEnd: c.now() + 840_000 });
      assert.equal(checks, 1);
      assert.equal(record.success, false);
      assert.equal(record.stop.reason, proof ? 'refused' : 'unknown-outcome');
      assert.equal(record.stop.code, proof ? 'purchase_cancelled' : 'payment_recovery_uncertain');
      assert.equal(buyer.sends.length + buyer.signs.length + buyer.count('nativePaymentLane') + buyer.count('reportWalletResult'), 0);
    }
  }
});

test('the composed recovery requires an approved native handoff, no issued transfer and a final client cancellation', async () => {
  const payer = '0x' + 'ab'.repeat(32), payee = '0x' + 'cd'.repeat(32), amount = TERMS.price.amountOs;
  const accountId = 'local:' + payer, operationId = RETAINED_ID;
  const sourceCapability = { pins: { network: TERMS.network, ...TERMS.domain }, transportBinding: { network: TERMS.network } };
  const terms = { ...TERMS, buyer: { accountId, wallet: payer }, seller: { ...TERMS.seller, payee },
    protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', nativePayment: NATIVE_AGREEMENT_PAYMENT,
      sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION, transportBinding: sourceCapability.transportBinding } };
  const operation = { ...op('payment_handoff', { stage: 'seller-committed' }, terms), accountId, termsHash: contentHash(terms) };
  const payload = { content: { type: 'native', from: payer, to: payee, nonce: 8, amount, data: ['native', { args: [payee, amount] }] } };
  const handoff = { payloadHash: payloadHash(payload), nonceFence: 7, expectedNonce: 8 };
  const coords = { ...handoff, payload, network: TERMS.network, kind: 'dem-transfer', from: payer };
  const events = [{ seq: 1, type: 'payment_handoff', data: handoff }];
  let issued = 'issued', cancelled = false, doubt = null;
  const calls = [];
  const recovery = paidRecovery({ accountId, operationId, sourceCapability,
    db: { prepare: () => ({ get: () => ({ signer_address: payer, terms_hash: operation.termsHash }) }) },
    ops: { get: () => operation, history: () => events }, coordinates: { get: () => coords },
    protocol: { async readIssuedPaymentForHandoff() {
      if (doubt) throw Object.assign(new Error('test'), doubt);
      return { status: issued };
    } },
    service: { async cancel(request) {
      calls.push(request);
      return { operation: { ...operation, status: cancelled ? 'cancelled' : 'payment_uncertain' }, cancelled };
    } } });
  assert.equal(await recovery.cancelUnissuedPayment(), null);
  issued = 'none';
  coords.reportedTxHash = PAY_HASH;
  assert.equal(await recovery.cancelUnissuedPayment(), null);
  coords.reportedTxHash = null;
  coords.nonceFence = 4;
  await assert.rejects(recovery.cancelUnissuedPayment(), { code: 'payment_recovery_uncertain' });
  assert.equal(calls.length, 0);
  coords.nonceFence = 7;
  assert.equal((await recovery.cancelUnissuedPayment()).cancelled, false);
  cancelled = true;
  assert.equal((await recovery.cancelUnissuedPayment()).cancelled, true);
  assert.deepEqual(calls, [{ accountId, operationId }, { accountId, operationId }]);

  // Only the refusal for a called key passes on to the client, and only behind the same earlier checks.
  calls.length = 0;
  const code = 'payment_recovery_uncertain', called = { code, details: { operationId, keyCalled: true } };
  for (const other of [{ code }, { code, details: { operationId } }, { code, details: { keyCalled: false } }, { code, details: { keyCalled: 'true' } },
    { code, details: { usedNonce: 9 } }, { code: 'dacs_protocol_unavailable', details: { keyCalled: true } }]) {
    doubt = other;
    await assert.rejects(recovery.cancelUnissuedPayment(), { code: other.code });
  }
  doubt = called;
  coords.reportedTxHash = PAY_HASH;
  assert.equal(await recovery.cancelUnissuedPayment(), null);
  coords.reportedTxHash = null;
  coords.nonceFence = 4;
  await assert.rejects(recovery.cancelUnissuedPayment(), { code });
  coords.nonceFence = 7;
  assert.equal(calls.length, 0);
  assert.equal((await recovery.cancelUnissuedPayment()).cancelled, true);
  assert.deepEqual(calls, [{ accountId, operationId }]);
});

test('the composed host lift requires matching local settlement, buyer and host id before protocol recheck', async () => {
  const sellerSuspension = { id: 'held', cause: 'writes_stopped' };
  const operation = op('settled_verified', { stage: 'payment-observed', sellerSuspension });
  const calls = [], coords = { verifiedAt: TERMS.preparedAt };
  let outcome = 'chain_unavailable';
  const recovery = paidRecovery({ accountId: ACCOUNT, operationId: RETAINED_ID, coordinates: { get: () => coords },
    service: { async settleRetainedPayment(request) {
      assert.deepEqual(request, { accountId: ACCOUNT, operationId: RETAINED_ID });
      return { operation, verification: { outcome } };
    } },
    protocol: { async recheck(...args) { calls.push(args); return operation; } } });
  const blocked = { code: 'purchase_suspended' };
  await assert.rejects(recovery.resumePaidHostStop('held'), blocked);
  outcome = 'verified';
  await assert.rejects(recovery.resumePaidHostStop('other'), blocked);
  sellerSuspension.cause = 'seller_refused';
  await assert.rejects(recovery.resumePaidHostStop('held'), blocked);
  sellerSuspension.cause = 'writes_stopped';
  operation.accountId = 'other';
  await assert.rejects(recovery.resumePaidHostStop('held'), blocked);
  operation.accountId = ACCOUNT;
  assert.equal(calls.length, 0);
  await recovery.resumePaidHostStop('held');
  assert.deepEqual(calls, [[operation, coords, { resumeSuspensionId: 'held' }]]);
});

test('a failed reservation stops both unpaid resume paths before approval or handoff', async () => {
  for (const status of ['awaiting_approval', 'approved']) {
    const buyer = makeBuyer(), c = clock(), record = createRunRecord('2026-11-01T12:01:00.000Z'), attempted = [];
    const paymentGuard = { reserve(id) {
      attempted.push(id);
      throw Object.assign(new Error('test'), { code: 'state_dir_busy' });
    } };
    const operation = op(status, { stage: 'seller-committed' });
    await resumePurchase({ buyer, paymentGuard, latch: createRunLatch(), record, selection: SELECTION, clock: c,
      passiveReadback: { service: passiveService() }, retained: { accountId: ACCOUNT, operationId: RETAINED_ID, token: 'tok-saved', operation },
      tokenWindowEnd: c.now() + 600_000 });
    assert.deepEqual(attempted, [RETAINED_ID]);
    assert.equal(record.stop.code, 'state_dir_busy');
    assert.equal(buyer.sends.length + buyer.signs.length + buyer.count('prepareHandoff') + buyer.count('issueApprovalChallenge'), 0);
  }
});
