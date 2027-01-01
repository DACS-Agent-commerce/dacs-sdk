import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  BUYER_CLOSINGS, UNAVAILABLE_DISPLAY, closedReason, displayNetwork, moneyFacts, projectPurchaseDisplay,
} from '../src/dacs/purchase-display.mjs';

const now = '2026-03-15T12:00:00.000Z';
const expiresAt = '2026-03-15T12:05:00.000Z';
const provenAt = '2026-03-01T10:00:00.000Z';
const tx = 'a'.repeat(64);
const payload = 'b'.repeat(64);
const operationId = 'pur_0123456789abcdef';
const buyer = 'buyer.example';
const seller = 'seller.example';
const jobId = 'job_display';
const expected = { state: 'expected', base: 'seller.example', revision: '1', admittedAt: null };
const matched = { ...expected, state: 'matched', admittedAt: now };
const removed = { state: 'ended', why: 'ADMISSION-NOT-LISTED' };
const problem = { code: 'seller_effect_pending', cause: 'unavailable', effect: 'possible', next: 'wait' };
const statusOnly = ['check status'];
const fetch = ['check status', 'fetch delivery'];
const uncertain = "We can't tell yet whether a payment was sent, so this purchase stays open while we look it up. Don't pay again.";
const number = 'Keep your order number: ' + operationId + '.';
const unclear = "Couldn't be checked now.";
const checked = (result, reason, words, claim = 'store.example') => ({
  claim, standing: 'checked', result, reason, note: null, provenAt: result === 'pass' ? provenAt : null,
  validUntil: null, checkedAt: now, words, detail: null,
});
const domain = {
  ...checked('pass', 'authenticated', 'Proven. store.example was linked to this Demos account on 1 March 2026. The Demos network checked it then.'),
  validUntil: '2026-03-31T10:00:00.000Z',
  detail: 'You accept checks up to 30 days old. This one counts until 31 March 2026.',
};
const claimed = (note) => ({
  claim: '@shop', standing: 'claimed', result: null, reason: null, note, provenAt: null, validUntil: null, checkedAt: now,
  words: 'Claimed only. The seller says this is its account. There is no check for it yet.' +
    ({ listed: ' One Demos node lists this account for the seller.', 'not-listed': " The Demos node we asked doesn't list it.", 'not-read': '' })[note],
  detail: null,
});
const credentials = {
  state: 'read', items: [
    domain,
    checked('fail', 'record-differs', "Checked, and not right. The proven record doesn't match what the seller says.", 'other.example'),
    checked('error', 'check-failed', unclear, 'books.example'),
    checked('indeterminate', 'record-not-provable', unclear, 'music.example'),
    claimed('listed'),
  ], notGiven: ['lei'],
};

function direction(evaluator, subject, state = 'recorded') {
  const binding = { evaluator, subject, requirementHash: null };
  const verified = { for: { ...binding }, state };
  if (state === 'recorded') {
    verified.checked = 'nothing';
    verified.record = { jobId, signer: evaluator, evaluatedParty: subject, requirementHash: null, overallDecision: 'pass' };
    verified.receipt = { contentHash: (evaluator === buyer ? 'c' : 'd').repeat(64) };
  }
  return { expected: binding, verified, control: state === 'recorded' ? 'proved' : 'unknown', historical: false };
}

function input(step = 'Pay') {
  const start = step === 'Start';
  const state = start ? 'absent' : 'recorded';
  return {
    now, mode: 'active', expired: false, blocked: null, money: 'clear', closed: null, ownHash: null,
    job: {
      operationId, jobId, revision: start ? 1 : 7, listingId: 'listing_display', listingVersion: 1,
      buyer, seller, account: 'account_display', network: 'testnet', chain: '1'.repeat(64), profile: 'dacs-tp-1',
      status: start ? 'agreement_pending' : 'awaiting_approval', stage: start ? 'identity' : 'seller-committed',
      commitmentSigner: start ? null : seller, delivery: 'not due', payloadHash: null, audit: 'pending', problem: null,
    },
    version: start ? expected : matched,
    credentials: start ? { state: 'not yet' } : credentials, required: [],
    directions: { buyerAboutSeller: direction(buyer, seller, state), sellerAboutBuyer: direction(seller, buyer, state) },
    amounts: { payer: buyer, recipient: 'payee.example', asset: 'DEM', principalOs: '100', feeCapOs: '3', maximumDebitOs: '103' },
    eligible: step ? { step, hash: (start ? '2' : '3').repeat(64), expiresAt } : null,
  };
}

function paid() {
  const row = input(null);
  Object.assign(row.job, { status: 'settled_verified', stage: 'payment-observed', delivery: 'verified', payloadHash: payload });
  return { ...row, money: 'proven', ownHash: tx };
}

const show = (row) => projectPurchaseDisplay(row, (_operation, _mode, guidance) => guidance.next);

function examples() {
  const settled = paid();
  settled.version = removed;
  settled.job.problem = { ...problem, code: 'delivery_pending', reason: 'Audit pending.' };
  const undecided = input(null);
  undecided.directions.sellerAboutBuyer = direction(seller, buyer, 'undecided');
  const waiting = input('Start');
  waiting.job.revision++;
  waiting.job.problem = problem;
  waiting.eligible = null;
  waiting.blocked = 'direction-missing';
  const handoff = input(null);
  handoff.job.status = 'payment_handoff';
  handoff.money = 'exposed';
  return {
    start: show(input('Start')), pay: show(input()), paid: show(settled), undecided: show(undecided),
    waiting: show(waiting), unavailable: show(null), handoff: show(handoff),
  };
}

test('Recorded displays match the seven buyer outcomes', () => {
  const actual = examples();
  assert.deepEqual(actual, JSON.parse(readFileSync(new URL('./fixtures/purchase-display-outputs.json', import.meta.url))));
  assert.deepEqual(actual.start.actions, ['review Start']);
  assert.deepEqual(actual.pay.actions, ['review Pay']);
  assert.deepEqual(actual.paid.actions, fetch);
  assert.equal(actual.paid.problem.reason, 'Audit pending.');
  assert.equal(actual.undecided.sellerAboutBuyer.result, 'indeterminate');
  assert.equal(actual.waiting.payment.state, 'not started');
  assert.deepEqual(actual.unavailable, { format: 'purchase-display/v1', reason: 'Verification unavailable', actions: [], next: 'Check status.' });
  assert.equal(actual.handoff.payment.state, 'possible');
  assert.equal(actual.handoff.payment.txHash, null);
  assert.ok(actual.handoff.next.endsWith(number));
});

test('Identity and stage bind the full immutable display', () => {
  for (const patch of [{ operationId: 'x' }, { jobId: '' }, { buyer: seller }, { revision: -1 }, { listingId: null },
    { listingVersion: 0 }, { buyer: null }, { seller: '' }, { account: '' }, { network: '' }, { chain: 'bad' },
    { profile: null }, { status: 'other' }, { stage: 'other' }, { stage: undefined }, { commitmentSigner: '' }]) {
    assert.equal(show({ ...input(), job: { ...input().job, ...patch } }), UNAVAILABLE_DISPLAY);
  }
  assert.equal(show({ ...input(), now: 'bad' }), UNAVAILABLE_DISPLAY);
  assert.equal(show({ ...input(), mode: 'other' }), UNAVAILABLE_DISPLAY);
  assert.equal(projectPurchaseDisplay(input(), () => ''), UNAVAILABLE_DISPLAY);
  const out = show(input());
  assert.equal(out.stage, 'seller-committed');
  assert.throws(() => { out.credentials.items[0].words = ''; }, TypeError);
  assert.ok(Object.isFrozen(out.actions));
  assert.ok(!Object.isFrozen(domain));
  for (const stage of ['payment-observed', 'native-payment-evidence-held', 'other']) {
    const row = paid();
    row.job.stage = stage;
    assert.equal(show(row).stage, stage === 'other' ? null : stage);
    assert.deepEqual(show(row).actions, fetch);
    row.money = 'exposed';
    assert.ok(show(row).next.endsWith(number));
  }
});

test('Only the signed network and its testnet name are shown', () => {
  assert.equal(displayNetwork('demos-testnet', 'testnet'), 'testnet');
  assert.equal(displayNetwork('demos-devnet', 'testnet'), null);
  assert.equal(displayNetwork('demos-testnet', 'mainnet'), null);
  assert.equal(displayNetwork('demos-testnet'), 'demos-testnet');
});

test('Private input and unrecognized reasons stay out of the display', () => {
  const row = input();
  const extra = { challenge: 'private', nonce: 'private', token: 'private', signature: 'private' };
  const original = show(row);
  for (const part of [row, row.job, row.eligible, row.directions.buyerAboutSeller.verified.record]) Object.assign(part, extra);
  assert.deepEqual(show(row), original);
  for (const patch of [{ reason: 'z'.repeat(43) }, { reason: tx }, { reason: 'a\nb' }, { token: 'private' }, { code: 'bad code' }]) {
    row.job.problem = { ...problem, ...patch };
    assert.equal(show(row), UNAVAILABLE_DISPLAY);
  }
  row.job.problem = null;
  row.blocked = 'seller error ' + tx;
  assert.deepEqual(show(row).actions, []);
  assert.equal(show(row).reason, 'Verification unavailable');
  assert.ok(!JSON.stringify(show(row)).includes(tx));
});

test('The buyer list and dated identity check govern Start and Pay', () => {
  for (const step of ['Start', 'Pay']) {
    const row = input(step);
    assert.deepEqual(show({ ...row, version: matched }).actions, ['review ' + step]);
    assert.deepEqual(show({ ...row, version: expected }).actions, step === 'Start' ? ['review Start'] : []);
  }
  for (const [state, why, words] of [
    ['ended', 'ADMISSION-NOT-LISTED', 'This seller is not on your own list. Check who it is and read its Listing, and add it only if you want to buy from it.'],
    ['ended', 'ADMISSION-OTHER-VERSION', 'You added this seller for another version of this program.'],
    ['ended', 'ADMISSION-MISSING', "This purchase was started without the check of the other side's version."],
    ['ended', 'ADMISSION-OTHER-SESSION', "The saved check of the other side's version belongs to another purchase."],
    ['ended', 'ADMISSION-OTHER-PARTY', 'Somebody else answered in place of this seller.'],
    ['unknown', 'ADMISSION-LIST-UNREADABLE', "Your own list couldn't be read."],
    ['unknown', 'ADMISSION-LISTED-TWICE', 'This seller is on your own list twice. Remove it and add it once.'],
  ]) {
    const out = show({ ...input('Start'), version: { state, why }, listing: matched, directory: matched, message: matched });
    assert.deepEqual(out.versionMatch, { state, why, words, base: null, revision: null, admittedAt: null });
    assert.equal(out.review, null);
    assert.equal(out.reason, words);
  }
  for (const version of [null, { state: 'ended', why: 'other' }, { ...matched, admittedAt: null },
    { ...expected, admittedAt: now }, { ...matched, base: null }, { ...expected, revision: '' }]) {
    const out = show({ ...input('Start'), version });
    assert.equal(out.versionMatch.state, 'unknown');
    assert.equal(out.versionMatch.words, 'Not known.');
    assert.equal(out.review, null);
  }
});

test('Credentials preserve ordered evidence, dates and claimed accounts', () => {
  const old = ['proof-out-of-date', 'older-than-limit'].map(reason => ({
    ...domain, result: 'fail', reason, words: 'Proof is out of date. store.example was linked on 1 March 2026. The owner has to link it again.',
  }));
  const lei = { ...checked('pass', 'current', "Proven. The number is current in the public company register. This doesn't prove that the seller is that company.", 'company number'),
    detail: 'Read by the Demos network, not by us.' };
  const items = [...credentials.items, ...old, claimed('not-listed'), claimed('not-read'), lei];
  const bundle = { state: 'read', items, notGiven: [] };
  assert.deepEqual(show({ ...input(), credentials: bundle }).credentials, bundle);
  const item = { ...claimed('listed'), result: 'pass', reason: 'authenticated', provenAt, validUntil: expiresAt };
  assert.deepEqual(show({ ...input(), credentials: { ...bundle, items: [item] } }).credentials.items, [claimed('listed')]);
  for (const kind of ['domain', 'social', 'lei']) {
    const missing = { state: 'read', items: [], notGiven: [kind] };
    assert.deepEqual(show({ ...input(), credentials: missing }).credentials, missing);
  }
});

test('A damaged credential makes the whole list unknown and leaves other facts intact', () => {
  for (const row of [input(), paid()]) {
    const unknown = show({ ...row, credentials: null });
    assert.deepEqual(unknown.credentials, { state: 'unknown', items: [], notGiven: [] });
    for (const patch of [{ result: 'yes' }, { words: undefined }, { claim: 'x\ny' }, { detail: '\u202e' },
      { words: 'a'.repeat(601) }, { claim: '\ud800' }, { provenAt: null }, { reason: '' },
      { result: 'fail', reason: 'proof-out-of-date', provenAt: null },
      { result: 'fail', reason: 'older-than-limit', provenAt: 'bad' }, { standing: 'claimed', note: 'bad' }]) {
      const items = [domain, { ...domain, ...patch }];
      assert.deepEqual(show({ ...row, credentials: { ...credentials, items } }), unknown);
    }
    assert.deepEqual(show({ ...row, credentials: { ...credentials, notGiven: ['other'] } }), unknown);
    assert.deepEqual(show({ ...row, credentials: { ...credentials, notGiven: Array(1) } }), unknown);
  }
});

test('Unclear checks keep their result and the reason for closing', () => {
  for (const [result, reasons] of [
    ['indeterminate', ['record-unavailable', 'record-not-provable', 'no-longer-recorded', 'not-current', 'read-not-provable', 'check-failed']],
    ['error', ['check-failed', 'claim-malformed', 'too-many-claims', 'recipe-not-usable', 'register-unavailable', 'answer-unreadable']],
  ]) {
    for (const reason of reasons) {
      const row = input(null);
      const item = checked(result, reason, unclear);
      row.credentials = { ...credentials, items: [item] };
      assert.deepEqual(show(row).credentials.items, [item]);
      row.job.status = 'cancelled';
      row.directions.sellerAboutBuyer.verified.record.overallDecision = result;
      for (const closed of ['closed by us, reason: something we require could not be checked',
        'closed by us, reason: the seller could not check something it requires']) {
        const out = show({ ...row, closed });
        assert.equal(out.reason, closed);
        assert.equal(out.sellerAboutBuyer.result, result);
        assert.equal(out.credentials.items[0].words, unclear);
        assert.doesNotMatch(out.reason, /verified|did not pass/);
      }
    }
  }
});

test('Optional credentials leave each review unchanged', () => {
  for (const step of ['Start', 'Pay']) {
    const row = input(step);
    const { actions, reason, next } = show({ ...row, credentials: null });
    for (const bundle of [{ state: 'unknown' }, { state: 'not yet' }, ...credentials.items.map(it => ({ ...credentials, items: [it] }))]) {
      const out = show({ ...row, credentials: bundle });
      assert.deepEqual(out.actions, actions);
      assert.equal(out.reason, reason);
      assert.equal(out.next, next);
    }
  }
});

test('Buyer requirements distinguish empty from unknown', () => {
  for (const required of [[], ['You require proof of store.example.'], null]) {
    assert.deepEqual(show({ ...input(), required }).required, required);
  }
  for (const required of [undefined, ['a\nb'], [''], ['\u2028'], ['\u2066']]) {
    assert.equal(show({ ...input(), required }).required, null);
  }
});

test('Reviews require a current offer and the evidence for that step', () => {
  const start = input('Start');
  start.directions.buyerAboutSeller = direction(buyer, seller, 'failed-unsigned');
  assert.deepEqual(show(start).actions, ['review Start']);
  assert.equal(show(start).buyerAboutSeller.result, 'failed');
  assert.equal(show(start).reason, null);
  const pay = input();
  pay.directions.buyerAboutSeller = start.directions.buyerAboutSeller;
  const signed = input('Start');
  signed.directions.buyerAboutSeller = direction(buyer, seller);
  signed.directions.buyerAboutSeller.verified.record.overallDecision = 'fail';
  const refused = input('Start');
  refused.directions.sellerAboutBuyer = direction(seller, buyer, 'failed-unsigned');
  for (const row of [pay, signed, refused]) {
    assert.equal(show(row).reason, 'failed');
    assert.deepEqual(show(row).actions, statusOnly);
    assert.equal(show(row).review, null);
  }
  for (const change of [
    row => { row.amounts.maximumDebitOs = '106'; }, row => { row.amounts.asset = 'other'; },
    row => { row.amounts.feeCapOs = null; }, row => { row.amounts.principalOs = '0100'; },
    row => { row.job.commitmentSigner = null; }, row => { row.job.status = 'approved'; },
    row => { row.eligible.hash = ''; }, row => { row.eligible.expiresAt = now; },
    row => { row.directions.sellerAboutBuyer.verified.receipt = null; },
    row => { row.directions.buyerAboutSeller.verified.receipt = null; },
  ]) {
    const row = input();
    change(row);
    const out = show(row);
    assert.deepEqual(out.actions, []);
    assert.equal(out.reason, 'Verification unavailable');
    assert.equal(out.review, null);
  }
  assert.equal(show({ ...start, now: expiresAt }).review, null);
  start.directions.sellerAboutBuyer = null;
  assert.equal(show(start).review, null);
});

test('Each direction names its evaluator and preserves its own result', () => {
  for (const [side, evaluator, subject] of [['buyerAboutSeller', buyer, seller], ['sellerAboutBuyer', seller, buyer]]) {
    const row = input(null);
    const dir = row.directions[side];
    for (const [decision, result] of [['pass', 'passed'], ['fail', 'failed'], ['error', 'error'], ['indeterminate', 'indeterminate']]) {
      dir.verified.record.overallDecision = decision;
      const out = show(row)[side];
      assert.deepEqual(out, { evaluator, subject, requirementHash: null, signer: evaluator, control: 'proved',
        checked: 'nothing', state: 'recorded', result, receipt: dir.verified.receipt.contentHash, why: null });
      const unproved = structuredClone(row);
      unproved.directions[side].verified.receipt = null;
      assert.equal(show(unproved)[side].result, decision === 'pass' ? 'passed-unproved' : result);
      if (decision === 'pass') assert.equal(show(unproved).reason, 'Receipt pending');
    }
    for (const state of ['absent', 'failed-unsigned', 'undecided', 'unavailable']) {
      row.directions[side] = direction(evaluator, subject, state);
      const out = show(row);
      assert.equal(out[side].state, state);
      assert.equal(out[side].signer, null);
      assert.equal(out[side].result, ({ 'failed-unsigned': 'failed', undecided: 'indeterminate' })[state] ?? state);
      if (state === 'undecided') assert.equal(out.reason, 'The evaluator signed two different results.');
    }
    row.directions[side] = direction(evaluator, subject, 'refused');
    for (const why of ['late', 'wrong-sender', 'receipt-wrong', 'unsupported-kind', 'ends-after-job', 'seller verified']) {
      row.directions[side].verified.why = why;
      const out = show(row);
      if (why === 'ends-after-job' || why === 'seller verified') assert.equal(out[side].state, 'unavailable');
      else {
        assert.equal(out[side].result, why === 'unsupported-kind' ? 'unsupported' : 'refused');
        assert.equal(out.reason, why === 'unsupported-kind' ? 'unsupported' : why);
      }
    }
  }
});

test('A different binding or malformed record cannot authorize Pay', () => {
  for (const change of [
    dir => { dir.expected = direction(seller, buyer).expected; },
    dir => { dir.verified.for = direction(seller, buyer).expected; },
    dir => { dir.verified.record.signer = seller; }, dir => { dir.verified.record.evaluatedParty = buyer; },
    dir => { dir.verified.record.requirementHash = 'other'; }, dir => { dir.verified.record.jobId = 'other'; },
    dir => { dir.verified.checked = null; }, dir => { dir.verified.receipt.contentHash = 'bad'; },
  ]) {
    const row = input();
    const dir = row.directions.buyerAboutSeller;
    change(dir);
    assert.equal(show(row).buyerAboutSeller.state, 'unavailable');
    assert.equal(show(row).buyerAboutSeller.evaluator, buyer);
    assert.equal(show(row).buyerAboutSeller.subject, seller);
    assert.equal(show(row).review, null);
    if (dir.expected.evaluator === seller || dir.verified.for.evaluator === seller) {
      dir.verified.state = 'absent';
      assert.equal(show(row).buyerAboutSeller.state, 'unavailable');
    }
  }
});

test('Pending checks, expiry and historical records govern unpaid reviews', () => {
  const row = input('Start');
  row.job.problem = problem;
  row.eligible = null;
  const waiting = 'The seller is still waiting for your check to finish. Nothing failed and nothing was paid; your purchase stays open while we try again.';
  for (const blocked of [null, 'direction-missing']) {
    assert.equal(show({ ...row, blocked }).reason, waiting);
    assert.equal(show({ ...row, blocked }).next, 'Check status.');
  }
  assert.equal(show({ ...row, blocked: 'receipt-wrong' }).reason, 'receipt-wrong');
  assert.equal(show({ ...row, money: 'exposed' }).reason, uncertain);
  const pay = input();
  pay.job.problem = problem;
  assert.deepEqual(show(pay).actions, ['review Pay']);
  const expired = show({ ...pay, expired: true });
  assert.equal(expired.reason, 'Approval expired');
  assert.equal(expired.buyerAboutSeller.result, 'passed');
  assert.equal(expired.sellerAboutBuyer.result, 'passed');
  assert.equal(expired.review, null);
  assert.match(expired.next, /First check its payment status/);
  pay.directions.buyerAboutSeller.historical = true;
  assert.equal(show(pay).reason, 'Record found on chain only');
  assert.equal(show(pay).review, null);
});

test('Historical, stopped and incompatible purchases preserve payment boundaries', () => {
  const row = paid();
  row.eligible = input().eligible;
  const diagnostic = show({ ...row, mode: 'diagnostic' });
  assert.equal(diagnostic.reason, 'Historical purchase');
  assert.equal(diagnostic.next, 'Payment status: unknown. Do not pay again. ' + number);
  assert.equal(diagnostic.payment.state, 'unknown');
  assert.equal(diagnostic.payment.txHash, null);
  assert.equal(diagnostic.delivery, 'unknown');
  assert.equal(diagnostic.audit, 'unknown');
  assert.equal(diagnostic.review, null);
  assert.equal(show({ ...input(), mode: 'stopped' }).reason, 'Purchase stopped');
  row.mode = 'incompatible';
  assert.equal(show(row).reason, 'PROFILE-JOB-HELD');
  assert.deepEqual(show(row).actions, fetch);
  assert.equal(show(row).next, 'Read delivery.');
  row.job.delivery = 'due';
  const next = 'Use a version that knows this profile. Do not pay again.';
  assert.deepEqual(show(row).actions, statusOnly);
  assert.equal(show(row).next, next);
  row.money = 'exposed';
  assert.equal(show(row).next, next + ' ' + number);
  assert.deepEqual(show(row).actions, statusOnly);
  assert.deepEqual(show({ ...input(), mode: 'incompatible' }).actions, []);
  row.job.status = 'cancelled';
  assert.equal(show({ ...row, money: 'clear', closed: 'the buyer cancelled', ownHash: null }).reason, 'the buyer cancelled');
});

test('Delivery stays available after payment and needs a payload hash', () => {
  const row = { ...paid(), expired: true, mode: 'stopped', version: removed };
  assert.deepEqual(show(row).actions, fetch);
  assert.equal(show(row).delivery, 'verified');
  assert.equal(show(row).payloadHash, payload);
  assert.equal(show(row).next, 'Read delivery.');
  row.job.payloadHash = null;
  assert.equal(show(row).delivery, 'due');
  assert.equal(show(row).payloadHash, null);
  row.job.delivery = 'due';
  assert.equal(show(row).next, 'Fetch delivery.');
  assert.equal(show(row).audit, 'pending');
  assert.deepEqual(show(row).actions, fetch);
  row.job.audit = 'verified';
  row.job.payloadHash = payload;
  for (const delivery of ['verified', 'due', 'unknown', 'not due']) {
    row.job.delivery = delivery;
    for (const money of ['unknown', 'exposed']) {
      const out = show({ ...row, money });
      assert.equal(out.delivery, 'unknown');
      assert.equal(out.payloadHash, null);
      assert.equal(out.audit, 'unknown');
    }
    for (const closed of [null, 'the buyer cancelled']) {
      row.job.status = closed ? 'cancelled' : 'approved';
      const out = show({ ...row, money: 'clear', ownHash: null, closed });
      assert.equal(out.delivery, 'not due');
      assert.equal(out.payloadHash, 'none yet');
      assert.equal(out.audit, 'unknown');
    }
  }
});

const open = ['agreement_pending', 'awaiting_approval', 'approved'];
test('a cancellation without protocol state needs its own closing event', () => {
  const operation = { status: 'cancelled' };
  assert.equal(closedReason(operation, []), null);
  assert.equal(closedReason(operation, [{ type: 'cancelled', data: { reason: 'cancelled by account owner' } }]), 'the buyer cancelled');
});

const ended = ['cancelled', 'expired', 'superseded', 'agreement_rejected', 'terms_changed'];
const handed = ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified', 'payment_failed', 'payment_mismatch'];
const statuses = [...open, ...ended, ...handed];
const cancel = 'the buyer cancelled';

test('Only proven payment with a valid transaction hash reads paid', () => {
  for (const [money, ownHash, status, closed, state, hash] of [
    ['proven', tx, 'settled_verified', null, 'paid', tx],
    ['proven', null, 'settled_verified', null, 'unknown', null],
    ['proven', tx.toUpperCase(), 'settled_verified', null, 'unknown', null],
    ['exposed', '0x' + tx, 'payment_handoff', null, 'unknown', null],
    ['exposed', tx, 'payment_handoff', null, 'possible', tx],
    ['exposed', null, 'payment_handoff', null, 'possible', null],
    ['unknown', tx, 'approved', null, 'unknown', null],
    ['clear', null, 'approved', null, 'not started', 'none yet'],
    ['clear', null, 'cancelled', cancel, 'unpaid', 'none yet'],
    ['clear', tx, 'cancelled', cancel, 'unknown', null],
    ['clear', null, 'approved', cancel, 'unknown', null],
    ['clear', null, 'cancelled', 'other', 'unknown', null],
    ...handed.map(status => ['clear', null, status, null, 'unknown', null]),
  ]) {
    const row = input();
    row.job.status = status;
    const out = show({ ...row, money, ownHash, closed });
    assert.equal(out.payment.state, state);
    assert.equal(out.payment.txHash, hash);
  }
});

function facts(status, patch = {}, protocol = {}) {
  return moneyFacts({
    operation: { status, state: { protocol: { paymentRequest: 'no payment request yet', ...protocol } } },
    handoff: ended.includes(status) ? 'unknown' : 'none', held: false, final: false, receipts: {}, coords: null, history: [], ...patch,
  });
}

function fromFacts(status, money, expired = false) {
  const row = input();
  row.job.status = status;
  row.job.delivery = 'unknown';
  return show({ ...row, ...money, expired });
}

test('Money facts distinguish final receipts, exposure and contradictory evidence', () => {
  const receipts = { payment: { txHash: tx } };
  for (const status of statuses) {
    const final = facts(status, { receipts, final: true });
    assert.deepEqual(final, { money: 'proven', ownHash: tx, closed: null });
    assert.deepEqual(fromFacts(status, final).actions, fetch);
    for (const money of [facts(status, { final: true }), facts(status, { receipts }),
      facts(status, { handoff: 'present' }), facts(status, { coords: {} }),
      ...['handed to the wallet', undefined].map(paymentRequest => facts(status, { handoff: 'none' }, { paymentRequest })),
      facts(status, { handoff: 'none' }, { nativePaymentLaneIssued: true })]) {
      assert.equal(money.money, handed.includes(status) ? 'exposed' : 'unknown');
      const out = fromFacts(status, money, true);
      assert.equal(out.review, null);
      assert.equal(out.reason, ended.includes(status) ? 'Payment status: unknown. Do not pay again.' : uncertain);
      assert.ok(out.next.endsWith(number));
    }
  }
  assert.equal(facts('broadcast_reported', { coords: { reportedTxHash: tx } }).ownHash, tx);
});

test('An open purchase needs affirmative evidence of no payment even past its deadline', () => {
  for (const status of open) {
    for (const expired of [true, false]) {
      for (const held of [true, undefined, null]) {
        const out = fromFacts(status, facts(status, { held }), expired);
        assert.equal(out.payment.state, 'unknown');
        assert.equal(out.reason, uncertain);
        assert.ok(out.next.endsWith(number));
        assert.equal(out.review, null);
      }
      const clear = fromFacts(status, facts(status), expired);
      assert.equal(clear.payment.state, 'not started');
      if (expired) assert.equal(clear.reason, 'Approval expired');
    }
  }
});

test('Saved closing events determine the unpaid reason', () => {
  const event = (type, reason) => [{ type, data: { reason } }];
  const closed = (endReason, history) => fromFacts('cancelled', facts('cancelled', { history }, { endReason }));
  const reasons = [
    'closed by us, reason: the check failed', 'withdrawn by us, reason: the check was interrupted',
    'withdrawn by us, reason: the seller is no longer on our own list',
    'withdrawn by us, reason: the time limit of a required check ran out',
    'closed by us, reason: something we require could not be checked', 'closed by us, reason: the seller could not check something it requires',
    'withdrawn by us, reason: our record of the check is missing or was changed',
    'withdrawn by us, reason: undecided records', 'closed by us, reason: the identity answer was refused',
    "closed by us, reason: the seller's check failed", 'withdrawn by us, reason: the program was updated before the purchase was paid',
  ];
  for (const reason of reasons) {
    const out = closed(reason, event('closed_unpaid', reason));
    assert.equal(out.payment.state, 'unpaid');
    assert.equal(out.reason, reason);
    assert.equal(closed(reason, []).payment.state, 'not started');
    assert.equal(closed(reason, event('closed_unpaid', 'other')).payment.state, 'not started');
  }
  const first = 'another buyer was first';
  assert.equal(closed(first, event('another_buyer_first', first)).reason, first);
  assert.equal(closed(first, []).payment.state, 'not started');
  assert.equal(closed(first, event('closed_unpaid', first)).payment.state, 'not started');
  for (const reason of ['closed by the buyer before any payment was handed out', 'cancelled by account owner']) {
    assert.equal(closed(null, event('cancelled', reason)).reason, cancel);
  }
  assert.equal(facts('expired', { history: event('expired') }).closed, 'the time is over');
  for (const status of ended) {
    const out = fromFacts(status, facts(status));
    assert.equal(out.payment.state, 'not started');
    assert.equal(out.review, null);
    assert.equal(out.reason, status === 'terms_changed' ? 'The terms changed before any payment was handed out, so this purchase has ended.'
      : 'This purchase has ended. Check its payment status before you prepare a new one.');
  }
});

test('Display lists contain the values checked on the first read', () => {
  function changing(value) {
    let reads = 0;
    return Object.defineProperty([], 0, { get: () => reads++ === 0 ? value : 'other\nline' });
  }
  const row = { ...input(), required: changing('One line'), credentials: { ...credentials, notGiven: changing('lei') } };
  const out = show(row);
  assert.deepEqual(out.required, ['One line']);
  assert.deepEqual(out.credentials.notGiven, ['lei']);
});

test('Version names occupy one visible line', () => {
  for (const patch of [{ base: 'a\nb' }, { revision: '1\u2066' }]) {
    assert.equal(show({ ...input(), version: { ...matched, ...patch } }).versionMatch.state, 'unknown');
  }
});

test('Buyer cancellation reasons are fixed', () => {
  assert.ok(Object.isFrozen(BUYER_CLOSINGS));
});

test('An unreadable receipt record leaves a cancellation uncertain', () => {
  assert.equal(facts('cancelled', { receipts: null }).money, 'unknown');
});

test('An owner cancellation after handout requires matching source proof', () => {
  const coords = { payloadHash: payload, nonceFence: 4, expectedNonce: 5 };
  const stopped = { ...coords, kind: 'operator-source-cancelled', chainNonce: 4 };
  const consumed = { ...coords, kind: 'operator-source-refused-consumed', chainNonce: 5, consumedBy: tx };
  const result = (sourceCancelProof, patch) => fromFacts('cancelled', facts('cancelled', {
    coords, handoff: 'present', history: [{ type: 'cancelled', data: { sourceCancelProof, consumedBy: sourceCancelProof?.consumedBy } }], ...patch,
  }, { paymentRequest: 'handed to the wallet' }));
  for (const proof of [stopped, consumed]) {
    const out = result(proof);
    assert.equal(out.payment.state, 'unpaid');
    assert.equal(out.reason, cancel);
    assert.equal(out.delivery, 'not due');
    for (const patch of [{ payloadHash: 'invalid' }, { expectedNonce: undefined }, { expectedNonce: -1 }]) {
      assert.equal(result({ ...proof, ...patch }, { coords: { ...coords, ...patch } }).payment.state, 'unknown');
    }
    for (const patch of [{ payloadHash: tx }, { nonceFence: 3 }, { expectedNonce: 6 }]) {
      assert.equal(result({ ...proof, ...patch }).payment.state, 'unknown');
    }
    for (const patch of [{ coords: { ...coords, reportedTxHash: tx } }, { receipts: { payment: { txHash: tx } } }, { held: true }]) {
      assert.equal(result(proof, patch).payment.state, 'unknown');
    }
  }
  for (const proof of [null, { ...stopped, chainNonce: 5 }, { ...consumed, chainNonce: 4 }, { ...consumed, consumedBy: null }]) {
    assert.equal(result(proof).payment.state, 'unknown');
  }
  const event = { type: 'cancelled', data: { sourceCancelProof: consumed, consumedBy: tx } };
  const readBack = sameTerms => ({ type: 'handoff_nonce_consumed', data: { txHash: tx, sameTerms } });
  for (const [history, state] of [
    [[event], 'unpaid'],
    [[readBack(false), event], 'unpaid'],
    [[readBack(true), event], 'unknown'],
    [[event, readBack(true)], 'unknown'],
    [[{ ...event, data: { ...event.data, consumedBy: payload } }], 'unknown'],
    [[{ ...event, data: { sourceCancelProof: consumed } }], 'unknown'],
  ]) assert.equal(result(consumed, { history }).payment.state, state);
});

test('Saved advice and order numbers follow payment uncertainty', () => {
  for (const next of ['new-unpaid-job', 'stop']) {
    const row = input();
    row.job.problem = { ...problem, next };
    for (const money of ['proven', 'exposed', 'unknown']) {
      assert.deepEqual(show({ ...row, money, ownHash: tx }).problem, { ...problem, next: 'read-only' });
    }
    row.job.status = 'cancelled';
    assert.equal(show({ ...row, closed: cancel }).problem.next, next);
  }
});

test('A purchase that may be paid never suggests starting another purchase', () => {
  let total = 0;
  for (const step of [null, 'Start', 'Pay']) {
    const row = input(step);
    for (const status of statuses) for (const money of ['clear', 'exposed', 'unknown', 'proven'])
    for (const ownHash of [null, tx]) for (const closed of [null, cancel]) for (const expired of [false, true])
    for (const mode of ['active', 'stopped', 'incompatible', 'diagnostic'])
    for (const next of ['stop', 'read-only', 'wait', 'fresh-consent', 'new-unpaid-job', 'operator'])
    for (const delivery of ['due', 'verified', 'not due', 'unknown']) {
      Object.assign(row.job, { status, delivery, payloadHash: payload, problem: { ...problem, next } });
      const out = show({ ...row, money, ownHash, closed, expired, mode });
      total++;
      if (['not started', 'unpaid'].includes(out.payment.state)) {
        assert.doesNotMatch(out.reason + out.next, /Payment status: unknown|Keep your order number/);
        continue;
      }
      assert.equal(out.review, null);
      assert.ok(!out.actions.some(action => action.startsWith('review')));
      assert.ok(!['stop', 'new-unpaid-job'].includes(out.problem.next));
      assert.doesNotMatch(out.reason + out.next, /new purchase|prepare|buy again/i);
      if (out.payment.state !== 'paid') assert.ok(out.next.endsWith(number));
    }
  }
  assert.equal(total, 129024);
});
