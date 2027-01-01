import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateModule } from './helpers/private-module.mjs';
import { address, seller, buyer, pin, agreementHash, sourceBinding, artifactAuthority, JOBS, deliveredHashFor, requestFor } from './helpers/d5-policy-fixtures.mjs';
import { sha256Hex } from '@kynesyslabs/dacs';
import { hourlyShare, sellerStartsPerHour, sellerApprovalSettings, policyRefusal, parsePolicyLedger, withContextHolds, heldPolicyBudget, SELLER_POLICY_WINDOW_MS, SELLER_LEDGER_HEADER_FORMAT, SELLER_ISSUANCE_JOURNALS } from '../src/devnet-demo/operator-approval.mjs';
import { JOB } from './helpers/protocol-fixture.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { FIXTURE_RECEIPT_FEE_CEILINGS, TEST_ENROLLMENT_KEY } from './helpers/cli-start-world.mjs';
const CONTEXT = 'dacs-node2-seller-context-admission/v1', SIGN = 'dacs-node2-seller-policy-sign-authorization/v1', EVIDENCE = 'dacs-node2-operator-approval-evidence/v1', ATTEMPT = 'dacs-node2-seller-policy-attempt/v1';
const reservationId = '00000000-0000-4000-8000-000000000001', attemptId = '00000000-0000-4000-8000-000000000002';
const requestBytes = JSON.stringify({ content: { jobId: JOB, artifactKind: 'CompositeVerificationRecord', debit: { totalOs: '4' } } }), approvalHash = sha256Hex(requestBytes);
const signRow = { format: SIGN, reservationId, approvalHash, requestBytes, totalOs: '4', recordedAt: 100 };
const hold = { format: CONTEXT, event: 'hold', holdId: 'TEST hold', jobId: JOB, effect: 'a'.repeat(64), writes: 2, totalOs: '4', recordedAt: 100 };
const completion = { format: ATTEMPT, reservationId, approvalHash, outcome: 'spent', recordedAt: 200 };
const confirmation = { format: EVIDENCE, decision: 'approved', approvalMode: 'policy', reservationId, confirmation: true, approvalHash, requestBytes, totalOs: '6', recordedAt: 101 };
const parse = rows => parsePolicyLedger(rows.map(row => JSON.stringify(row)).join('\n'));
const budget = (rows, at = 201) => heldPolicyBudget(withContextHolds(rows), at);

test('equal-time approvals before a context hold cannot consume its slots', () => {
  const first = parse([signRow, hold]), after = parse([hold, signRow]);
  assert.deepEqual(budget(first.rows), { writes: 3, totalOs: 12n }); assert.deepEqual(budget(after.rows), { writes: 2, totalOs: 8n });
});
for (const recordedAt of [99, 100, 101]) for (const order of ['before', 'after']) test(`projected attempt at ${recordedAt} ${order} a context hold converts by ledger order, not by its clock`, () => {
  const attempt = { format: EVIDENCE, decision: 'rejected', approvalMode: 'policy', policyReason: 'seller-record-missing', attemptId, approvalHash, requestBytes, recordedAt };
  const rows = parse(order === 'before' ? [attempt, hold] : [hold, attempt]).rows;
  assert.deepEqual(budget(rows), order === 'after' ? { writes: 2, totalOs: 8n } : { writes: 3, totalOs: 12n });
});
for (const totalOs of [4, [4], null, 9007199254740993]) for (const kind of ['context', 'sign', 'confirmation']) test(`${kind} amount refuses non-string ${JSON.stringify(totalOs)}`, () => {
  const rows = kind === 'context' ? [{ ...hold, totalOs }] : kind === 'sign' ? [{ ...signRow, totalOs }] : [signRow, { ...confirmation, totalOs }];
  assert.throws(() => parse(rows));
});
for (const recordedAt of [-1, 99]) test(`context release cannot precede its hold (${recordedAt})`, () => {
  assert.throws(() => parse([hold, { format: CONTEXT, event: 'release', holdId: hold.holdId, jobId: JOB, recordedAt }]));
});
test('header precedes every nonblank entry including ignored refusal entries', () => {
  const header = { format: SELLER_LEDGER_HEADER_FORMAT, journals: Object.fromEntries(SELLER_ISSUANCE_JOURNALS.map(name => [name, 'a'.repeat(32)])), recordedAt: 101 };
  assert.equal(parse([header, hold]).header.format, SELLER_LEDGER_HEADER_FORMAT);
  for (const row of [hold, { format: CONTEXT, event: 'refused', jobId: JOB, buyer: 'TEST buyer', reason: 'TEST limit', recordedAt: 100 }]) assert.throws(() => parse([row, header]));
});
test('unfinished signatures remain held across restart; confirmation counts larger debit once', () => {
  assert.deepEqual(budget(parse([signRow]).rows, 9e12), { writes: 1, totalOs: 4n });
  const result = parse([signRow, confirmation]); assert.equal(result.rows.length, 1); assert.equal(result.rows[0].confirmed, 'approved'); assert.deepEqual(budget(result.rows), { writes: 1, totalOs: 6n });
});
test('spent reservations expire from completion; released ones stop counting immediately', () => {
  const rows = parse([signRow, confirmation, completion]).rows;
  assert.deepEqual(budget(rows, 200 + SELLER_POLICY_WINDOW_MS - 1), { writes: 1, totalOs: 6n });
  assert.deepEqual(budget(rows, 200 + SELLER_POLICY_WINDOW_MS), { writes: 0, totalOs: 0n });
  assert.deepEqual(budget(parse([signRow, { ...completion, outcome: 'released', reason: 'wallet-released' }]).rows), { writes: 0, totalOs: 0n });
});
test('held manual attempt converts once at signature authority and completes once', () => {
  const held = { format: EVIDENCE, decision: 'rejected', approvalMode: 'policy', policyReason: 'seller-record-missing', attemptId, approvalHash, requestBytes, recordedAt: 90 };
  const manual = { format: EVIDENCE, decision: 'approved', attemptId, approvalHash, requestBytes, recordedAt: 91 };
  assert.deepEqual(budget(parse([held, manual]).rows), { writes: 1, totalOs: 4n });
  const authorized = { ...signRow, attemptId }, completed = { ...completion, attemptId };
  const final = parse([held, manual, authorized, completed]); assert.equal(final.attempts.get(attemptId).outcome, 'spent'); assert.deepEqual(budget(final.rows), { writes: 1, totalOs: 4n });
  assert.throws(() => parse([held, manual, authorized, completed, completed]));
});
for (const [first, second] of [['approved', 'approved'], ['approved', 'rejected'], ['rejected', 'approved'], ['rejected', 'rejected']]) test(`a held attempt refuses a second manual answer (${first}, then ${second})`, () => {
  const held = { format: EVIDENCE, decision: 'rejected', approvalMode: 'policy', policyReason: 'seller-record-missing', attemptId, approvalHash, requestBytes, recordedAt: 90 };
  const answer = decision => ({ format: EVIDENCE, decision, attemptId, approvalHash, requestBytes, recordedAt: 91 });
  assert.doesNotThrow(() => parse([held, answer(first)]));
  assert.throws(() => parse([held, answer(first), answer(second)]), error => error.ledgerLine === 3);
});
test('duplicate, mismatched and early completion cannot erase a live reservation', () => {
  for (const changed of [{ ...completion, approvalHash: 'b'.repeat(64) }, { ...completion, recordedAt: 99 }, { ...completion, reservationId: attemptId }]) assert.throws(() => parse([signRow, changed]));
  assert.throws(() => parse([signRow, completion, completion]));
});
test('original JSON failure retains its type and ledger line', () => {
  assert.throws(() => parsePolicyLedger(JSON.stringify(signRow) + '\n{'), error => error instanceof SyntaxError && error.ledgerLine === 2);
});

const { budgetRefusal, sellerApprovalSettings: budgetSettings } = await privateModule(new URL('../src/devnet-demo/operator-approval.mjs', import.meta.url), ['budgetRefusal']);
const dem = (amount) => String(BigInt(amount) * 1_000_000_000n);
const limitsOf = (maxWritesPerHour, total) => sellerApprovalSettings({ mode: 'policy', maxWritesPerHour, maxTotalOsPerHour: dem(total) });
const paidKinds = ['SettlementEvidence', 'Deliverable', 'SettlementEvidence'];

// Ask the policy about a new write or a two-slot context hold. Only accepted work enters the snapshot.
function hour(settings) {
  // The private module registers its own before-payment limits by object identity.
  const limits = budgetSettings(settings);
  const snapshot = { rows: [], attempts: new Map() };
  return (jobId, artifactKind, amount = 50, at = 100) => {
    const converting = artifactKind ? { jobId, artifactKind } : null, writes = converting ? 1 : 2;
    const refusal = budgetRefusal({ jobId, totalOs: dem(amount * writes), at, limits, writes, snapshot, converting, profile: FIXTURE_PROFILE });
    if (refusal) return refusal;
    if (converting) snapshot.rows.push({ jobId, artifactKind, decision: 'approved', policy: true, outcome: 'spent', completedAt: at, totalOs: dem(amount) });
    else snapshot.rows.push({ jobId, contextHold: String(jobId), writes, totalOs: dem(amount) });
    return null;
  };
}

for (const [writes, total, starts] of [[24, 1200, 4], [72, 3600, 12]]) {
  test(`all ${starts} starts fit with commitments and three paid writes each`, () => {
    const write = hour(limitsOf(writes, total));
    for (let i = 0; i < starts; i++) assert.equal(write(i), null);
    for (let i = 0; i < starts; i++) assert.equal(write(i, 'FinalityCommitmentRecord'), null);
    assert.equal(write(starts, 'FinalityCommitmentRecord'), 'hourly-write-limit');
    for (let i = 0; i < starts; i++) for (const kind of paidKinds) assert.equal(write(i, kind), null);
  });

  test(`the paid share of ${writes} writes fills independently and reopens after one hour`, () => {
    const write = hour(limitsOf(writes, total));
    for (let i = 0; i < starts; i++) for (const kind of paidKinds) assert.equal(write(i, kind, 4), null);
    assert.equal(write(starts, 'Deliverable', 4), 'hourly-write-limit');
    assert.equal(write(starts + 1), null);
    assert.equal(write(starts, 'Deliverable', 4, 100 + SELLER_POLICY_WINDOW_MS), null);
  });
}

test('the smaller of the write and debit allowances determines starts', () => {
  for (const [writes, total, starts] of [[24, 1200, 4], [72, 3600, 12], [72, 1200, 4], [24, 3600, 4], [5, 1200, 0], [6, 300, 1], [1000, 50000, 166]]) {
    assert.equal(sellerStartsPerHour(limitsOf(writes, total)), starts, `${writes} writes and ${total} DEM`);
  }
  assert.equal(sellerStartsPerHour({ ...limitsOf(72, 1200), maxWriteTotalOs: dem(25) }), 8);
});

test('the paid share includes the odd write and OS and a row without a kind counts in both shares', () => {
  const limits = budgetSettings({ mode: 'policy', maxWriteTotalOs: '5', maxWritesPerHour: 3, maxTotalOsPerHour: '9' });
  assert.deepEqual(hourlyShare(limits, false), { writes: 1, totalOs: 4n });
  assert.deepEqual(hourlyShare(limits, true), { writes: 2, totalOs: 5n });
  const row = { jobId: JOB, decision: 'approved', policy: true, outcome: null, totalOs: '4' };
  const ask = (artifactKind, saved, totalOs) => budgetRefusal({ jobId: JOB, totalOs, at: 9e12, limits, writes: 1, snapshot: { rows: [saved], attempts: new Map() }, converting: { artifactKind }, profile: FIXTURE_PROFILE });
  assert.equal(ask('FinalityCommitmentRecord', row, '5'), 'hourly-write-limit');
  // Its 4 OS leave 1 of the 5 OS of the paid share, and its write leaves one of two.
  assert.equal(ask('Deliverable', row, '5'), 'hourly-dem-limit');
  assert.equal(ask('Deliverable', row, '1'), null);
  // A row of the time before the payment takes nothing from the paid share.
  assert.equal(ask('Deliverable', { ...row, artifactKind: 'FinalityCommitmentRecord' }, '5'), null);
});

test('the paid debit limit applies while write slots remain', () => {
  const write = hour(limitsOf(24, 200));
  assert.equal(write(0, 'SettlementEvidence'), null);
  assert.equal(write(0, 'Deliverable'), null);
  assert.equal(write(0, 'SettlementEvidence', 1), 'hourly-dem-limit');
  assert.equal(write(0, 'SettlementEvidence', 4), 'hourly-dem-limit');
  assert.equal(write(1), null);
});

test('paid writes require observed payment before any hourly allowance applies', async () => {
  const policy = { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3,
    deliveredPayloadHash: deliveredHashFor, resolvePurchase: () => ({ jobId: JOBS[0], seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding,
      agreementHash, amountOs: dem(1), paymentObserved: false, paymentTxRef: null, prePaymentOpen: true }) };
  for (const artifactKind of ['Deliverable', 'SettlementEvidence']) {
    assert.equal(await policyRefusal(requestFor({ artifactKind, phase: 'pay-dem' }), policy, limitsOf(24, 1200)), 'payment-not-observed');
  }
});

test('a policy must cover a whole purchase before seller startup', async () => {
  const compositionUrl = new URL('../src/cli/seller-composition.mjs', import.meta.url);
  const { createSellerCapabilityFactory: counterpartyFactory } = await privateModule(
    compositionUrl, [],
    source => source.replace('import.meta.url', JSON.stringify(compositionUrl.href))
      .replace("if (KIT_TP1_VET_MODE === 'counterparty')", 'if (true)'));
  const config = { rpcUrl: 'https://rpc.example.invalid/', enrollmentAttestationKey: TEST_ENROLLMENT_KEY.trustedNode.publicKey,
    receiptFeeCeilings: FIXTURE_RECEIPT_FEE_CEILINGS, clockUncertaintyMs: 1000, maxFutureSkewMs: 1000 };
  for (const [sellerApproval, field] of [[limitsOf(5, 1200), 'maxWritesPerHour'], [limitsOf(24, 299), 'maxTotalOsPerHour']]) {
    assert.throws(() => counterpartyFactory({ ...config, sellerApproval }, { now: Date.now, enrollmentSourceFactory: () => {} }),
      { code: 'seller_config_invalid', message: new RegExp('sellerApproval[.]' + field) });
  }
});

function restartAt(t, helper) {
  const directory = mkdtempSync(join(tmpdir(), 'paid-share-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of ['seller', 'vet']) mkdirSync(join(directory, name), { mode: 0o700 });
  const child = fileURLToPath(new URL('./helpers/' + helper, import.meta.url));
  return (step) => {
    const result = spawnSync(process.execPath, [...process.execArgv, child, directory, step], { encoding: 'utf8' });
    assert.equal(result.signal, 'SIGKILL', result.error?.message ?? result.stderr);
    return JSON.parse(readFileSync(join(directory, 'buyer.json'), 'utf8'));
  };
}

test('a full paid share waits for expiry and an unresolved authorization survives process loss', t => {
  const run = restartAt(t, 'paid-policy-restart.mjs');
  assert.equal(run('fill').spent, 12);
  for (const step of ['claim', 'wait']) {
    const held = run(step);
    assert.deepEqual([held.reason, held.open, held.spent], ['hourly-write-limit', 0, 12]);
  }
  assert.equal(run('retry').open, 1);
  const unknown = run('unknown');
  assert.deepEqual([unknown.reason, unknown.open, unknown.spent], ['sign-authorization-open', 1, 12]);
});

test('a paid order waits across restarts for its hourly share and delivers once', t => {
  const run = restartAt(t, 'paid-write-restart.mjs');
  const paid = run('pay');
  for (const step of ['claim', 'wait']) {
    const held = run(step);
    assert.ok(held.reasons.includes('hourly-write-limit'), JSON.stringify(held.reasons));
    assert.deepEqual(held.sent, paid.sent);
    assert.deepEqual(held.confirms, paid.confirms);
    assert.equal(held.sent.includes('Deliverable'), false);
  }
  const done = run('retry');
  assert.deepEqual([done.http, done.status], [200, 'delivered']);
  assert.deepEqual(done.sent, [...paid.sent, ...paidKinds]);
  assert.deepEqual(done.confirms, [...paid.confirms, ...paidKinds]);
  const again = run('repeat');
  assert.deepEqual([again.status, again.sent, again.confirms], ['delivered', done.sent, done.confirms]);
});
