import test from 'node:test';
import assert from 'node:assert/strict';
import { projectPurchaseDisplay } from '../src/dacs/purchase-display.mjs';

const now = '2026-12-23T10:00:00.000Z', buyer = 'buyer', seller = 'seller';
const project = row => projectPurchaseDisplay(row, (_op, _mode, guidance) => guidance.next);

function offer(operationId, jobId, items) {
  function check(evaluator, subject, hash) {
    const expected = { evaluator, subject, requirementHash: null };
    return { expected, control: 'proved', verified: {
      for: expected, state: 'recorded', checked: 'nothing', receipt: { contentHash: hash.repeat(64) },
      record: { jobId, signer: evaluator, evaluatedParty: subject, requirementHash: null, overallDecision: 'pass' },
    } };
  }
  return {
    now, mode: 'active', blocked: null, money: 'clear', ownHash: null, closed: null,
    job: { operationId, jobId, buyer, seller, account: 'account', revision: 1, chain: '1'.repeat(64),
      listingId: 'listing', listingVersion: 1, network: 'testnet', profile: 'profile', commitmentSigner: seller,
      status: 'awaiting_approval', stage: 'seller-committed', problem: null, audit: 'pending' },
    version: { state: 'matched', base: 'base', revision: 'v1', admittedAt: now },
    directions: { buyerAboutSeller: check(buyer, seller, 'a'), sellerAboutBuyer: check(seller, buyer, 'b') },
    required: [], credentials: { state: 'read', items, notGiven: ['lei'] },
    amounts: { payer: buyer, recipient: seller, asset: 'DEM', principalOs: '100', feeCapOs: '3', maximumDebitOs: '103' },
    eligible: { step: 'Pay', hash: 'c'.repeat(64), expiresAt: '2026-12-23T10:15:00.000Z' },
  };
}

const item = (result, reason, words) => ({
  claim: 'domain:pass.example', standing: 'checked', result, reason, note: null,
  provenAt: result === 'pass' ? now : null, validUntil: null, checkedAt: now, words, detail: null,
});

test('H1 H2 H3 Q03-S1 the whole offer keeps four results, a claim, missing LEI and the exact debit', () => {
  const items = [
    item('pass', 'authenticated', 'Proven. pass.example was linked to this Demos account on 2026-12-01.'),
    item('fail', 'other-account', 'The link differs from the one the seller gave.'),
    item('error', 'read-error', "Couldn't be checked now."),
    item('indeterminate', 'record-unavailable', "Couldn't be checked now. This says nothing against the seller."),
    { ...item(null, null, 'Claimed only.'), claim: '@shop', standing: 'claimed', note: 'not-read' },
  ];
  const row = offer('pur_0123456789abcdef', '01JZ0000000000000000000001', items);
  const display = project(row);
  assert.equal(Object.keys(display).length, 29);
  assert.deepEqual(display.credentials, { state: 'read', items, notGiven: ['lei'] });
  assert.equal(display.payment.maximumDebitOs, '103');
  assert.deepEqual(display.actions, ['review Pay']);
  assert.deepEqual(display.review, row.eligible);
  for (const required of [[], null, ['The seller must have a web domain with a proven link to its Demos account.']]) {
    assert.deepEqual(project({ ...row, required }).required, required);
  }
  assert.deepEqual(project({ ...row, credentials: { state: 'not yet' } }).credentials, { state: 'not yet', items: [], notGiven: [] });
  assert.equal(project({ ...row, version: { state: 'ended', why: 'ADMISSION-NOT-LISTED' } }).review, null);
  assert.equal(project({ ...row, amounts: { ...row.amounts, maximumDebitOs: '102' } }).review, null);
});

test('Q03-S3 optional failed and unreadable credentials have distinct expected facts beside payment', () => {
  for (const [operationId, jobId, result, reason, words] of [
    ['pur_failedcred000001', '01JZ0000000000000000000003', 'fail', 'other-account', 'Checked, and not right. The domain is linked to another Demos account.'],
    ['pur_unreadable000001', '01JZ0000000000000000000007', 'indeterminate', 'record-unavailable', "Couldn't be checked now."],
  ]) {
    const row = offer(operationId, jobId, [item(result, reason, words)]);
    row.money = 'proven';
    row.ownHash = 'd'.repeat(64);
    Object.assign(row.job, { status: 'settled_verified', stage: 'delivered', delivery: 'verified', payloadHash: 'e'.repeat(64) });
    const display = project(row);
    assert.deepEqual(display.required, []);
    assert.equal(display.payment.state, 'paid');
    assert.equal(display.delivery, 'verified');
    assert.equal(display.credentials.items[0].result, result);
    assert.equal(display.credentials.items[0].words, words);
    assert.deepEqual([display.buyerAboutSeller.evaluator, display.buyerAboutSeller.subject], [buyer, seller]);
    assert.deepEqual([display.sellerAboutBuyer.evaluator, display.sellerAboutBuyer.subject], [seller, buyer]);
    assert.equal(display.buyerAboutSeller.checked, 'nothing');
  }
});
