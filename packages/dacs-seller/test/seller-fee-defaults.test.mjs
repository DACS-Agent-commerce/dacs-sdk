// Before and after payment, the default rolling hour allows 24 writes and 1,200 DEM.
// With default context holds, each start occupies one of ten places and holds two writes at the fee cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sellerApprovalFromConfig } from '../src/cli/config.mjs';
import { address, seller, buyer, pin, agreementHash, sourceBinding, artifactAuthority, T0, JOBS, PAYMENT_TX_REF, deliveredHashFor, requestFor, confirmationFor } from './helpers/d5-policy-fixtures.mjs';

const { composeSellerApproval, createExactOperatorApproval, createSellerContextAdmission, heldPolicyBudget, parsePolicyLedger, policyRefusal, sellerApprovalSettings, SELLER_POLICY_DEFAULTS, withContextHolds } = await import('../src/devnet-demo/operator-approval.mjs');

const DEM = 1_000_000_000n;
const ULID_DIGITS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const jobNumber = (index) => `01ARZ3NDEKTSV4RRFFQ69G5F${ULID_DIGITS[Math.floor(index / 32)]}${ULID_DIGITS[index % 32]}`;
const EFFECT = 'a'.repeat(64);

async function ledgerPath(t) {
  const root = await mkdtemp(join(tmpdir(), 'fee-defaults-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'approvals.jsonl');
}
const startOf = (admission, index) => admission.reserve({ jobId: jobNumber(index), effect: EFFECT, writes: 2, hold: `start-${index}` });
const heldAfterRestart = async (evidencePath) => heldPolicyBudget(withContextHolds(parsePolicyLedger(await readFile(evidencePath, 'utf8')).rows), T0);
const paidJob = () => ({ jobId: JOBS[0], seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding, agreementHash, amountOs: '1000000000', paymentObserved: true,
  paymentTxRef: { ...PAYMENT_TX_REF }, prePaymentOpen: null });
const policyInputs = (resolvePurchase) => ({ address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, resolvePurchase, paymentPhaseIndex: () => 2,
  deliveryPhaseIndex: () => 3, deliveredPayloadHash: deliveredHashFor });

test('the per-write default is 50 DEM and the hourly default 1,200 DEM; a 50 DEM write passes and 50 DEM plus 1 OS refuses write-fee-cap', async () => {
  assert.deepEqual({ ...SELLER_POLICY_DEFAULTS }, { maxWriteTotalOs: '50000000000', maxWritesPerHour: 24, maxTotalOsPerHour: '1200000000000' });
  const { mode, ...limits } = sellerApprovalSettings({ mode: 'policy' });
  assert.equal(mode, 'policy');
  assert.deepEqual(limits, { ...SELLER_POLICY_DEFAULTS }, 'a policy that names no limit takes the defaults');
  assert.deepEqual(sellerApprovalSettings(undefined), sellerApprovalSettings({ mode: 'policy' }), 'and so does a seller with no approval setting');
  const refusal = (rpcFeeDem) => policyRefusal(requestFor({ rpcFeeDem }), policyInputs(paidJob), sellerApprovalSettings(undefined));
  assert.equal(await refusal('47'), null, 'a write whose whole debit is 50 DEM passes');
  assert.equal(await refusal('47.000000001'), 'write-fee-cap', 'one OS more is refused');
});

test('the default policy from seller config admits all 24 before-payment writes', async t => {
  const evidencePath = await ledgerPath(t), sellerApproval = sellerApprovalFromConfig({ sellerApproval: null });
  const admission = createSellerContextAdmission({ evidencePath, sellerApproval, now: () => T0 });
  for (const jobId of JOBS.slice(0, 4)) {
    assert.equal(await admission.reserve({ jobId, effect: EFFECT, writes: 6, hold: jobId }), null);
  }
  assert.deepEqual(await heldAfterRestart(evidencePath), { writes: 24, totalOs: 1200n * DEM });
});

test('the 1,200 DEM hourly default admits a 100 DEM two-Vet hold that 96 DEM would refuse; ten new starts fill the available places', async (t) => {
  const narrow = createSellerContextAdmission({ evidencePath: await ledgerPath(t), sellerApproval: { mode: 'policy', maxTotalOsPerHour: '96000000000' }, now: () => T0 });
  assert.equal(await startOf(narrow, 0), 'hourly-dem-limit', 'a 96 DEM hour cannot hold 100 DEM');
  const evidencePath = await ledgerPath(t);
  const admission = createSellerContextAdmission({ evidencePath, sellerApproval: { mode: 'policy' }, now: () => T0 });
  assert.equal(await startOf(admission, 0), null, 'the default hour holds 100 DEM');
  assert.equal((await heldAfterRestart(evidencePath)).totalOs, 100n * DEM);
  for (let index = 1; index < 10; index++) assert.equal(await startOf(admission, index), null, `start ${index + 1} fits`);
  assert.deepEqual(await heldAfterRestart(evidencePath), { writes: 20, totalOs: 1000n * DEM }, 'ten starts use the pre-payment portion');
  assert.match(await startOf(admission, 10), /^hourly-/, 'the 11th start waits for a place');
});

for (const [key, value, reason] of [
  ['maxWriteTotalOs', '50000000000', 'hourly-write-limit'],
  ['maxTotalOsPerHour', '2400000000000', 'hourly-write-limit'],
  ['maxWritesPerHour', 30, 'hourly-dem-limit'],
]) test(`setting only ${key} admits 21 writes at the cap before payment`, async t => {
  const evidencePath = await ledgerPath(t);
  const admission = createSellerContextAdmission({ evidencePath, sellerApproval: { mode: 'policy', [key]: value }, now: () => T0 });
  for (let index = 0; index < 10; index++) assert.equal(await startOf(admission, index), null);
  const single = index => admission.reserve({ jobId: jobNumber(index), effect: EFFECT, writes: 1, hold: `single-${index}` });
  assert.equal(await single(10), null);
  assert.equal(await single(11), reason);
  assert.deepEqual(await heldAfterRestart(evidencePath), { writes: 21, totalOs: 1050n * DEM });
});

test('an explicit 100-write hour admits 48 two-write starts at the cap', async t => {
  const evidencePath = await ledgerPath(t);
  const sellerApproval = sellerApprovalSettings({ mode: 'policy', maxWritesPerHour: 100, maxTotalOsPerHour: '5000000000000' });
  const admission = createSellerContextAdmission({ evidencePath, sellerApproval, now: () => T0 });
  for (let index = 0; index < 48; index++) assert.equal(await startOf(admission, index), null);
  assert.equal(await startOf(admission, 48), 'hourly-write-limit');
  assert.deepEqual(await heldAfterRestart(evidencePath), { writes: 96, totalOs: 4800n * DEM });
});

test('ten unrelated starts leave room for one paid order\'s payment evidence, Deliverable and delivery evidence', async (t) => {
  const evidencePath = await ledgerPath(t);
  const admission = createSellerContextAdmission({ evidencePath, sellerApproval: { mode: 'policy' }, now: () => T0 });
  for (let index = 0; index < 10; index++) assert.equal(await startOf(admission, index), null, `start ${index + 1} fits`);
  assert.equal(await startOf(admission, 10), 'hourly-write-limit', 'ten starts fill the available places');
  const job = jobNumber(20);
  const policy = createExactOperatorApproval({ maxTotalOs: '50000000000', evidencePath, now: () => T0, sellerApproval: { mode: 'policy' },
    policy: policyInputs(() => ({ ...paidJob(), jobId: job })) });
  const approval = composeSellerApproval({ mode: 'policy', policy, manual: () => { throw new Error('manual must not be asked'); } });
  for (const request of [
    requestFor({ artifactKind: 'SettlementEvidence', phase: 'pay-dem', job, nonce: 1 }),
    requestFor({ artifactKind: 'Deliverable', job, nonce: 2 }),
    requestFor({ artifactKind: 'SettlementEvidence', phase: 'deliver-storage-program', job, nonce: 3 }),
  ]) {
    assert.equal(await approval(request), true, `${request.content.artifactKind} fits in the paid hour`);
    assert.equal(await approval.confirm(confirmationFor(request)), true);
    await approval.settle(request, 'spent');
  }
  assert.equal((await heldAfterRestart(evidencePath)).writes, 23, 'the aggregate counts all 20 before and 3 after');
});

test('a Vet uses its held slot and the before-payment limits independently of paid writes', async (t) => {
  const evidencePath = await ledgerPath(t), job = jobNumber(0);
  const settings = { evidencePath, now: () => T0, sellerApproval: { mode: 'policy' } };
  const admission = createSellerContextAdmission(settings);
  for (let index = 0; index < 9; index++) assert.equal(await startOf(admission, index), null);
  let paid = false;
  const purchase = (jobId) => jobId !== job ? null : { ...paidJob(), jobId, ...(!paid && { paymentObserved: false, paymentTxRef: null, prePaymentOpen: true }) };
  const approver = (limits) => {
    const policy = createExactOperatorApproval({ ...settings, maxTotalOs: '50000000000', sellerApproval: { mode: 'policy', ...limits }, policy: policyInputs(purchase) });
    t.after(() => policy.stop());
    return composeSellerApproval({ mode: 'policy', policy, manual: (request) => request.content.artifactKind === 'CompositeVerificationRecord' });
  };
  const approve = approver();
  const spend = async (request, approval = approve) => {
    assert.equal(await approval(request), true);
    assert.equal(await approval.confirm(confirmationFor(request)), true);
    await approval.settle(request, 'spent');
  };
  const write = (artifactKind, nonce, phase) => requestFor({ artifactKind, job, nonce, phase, rpcFeeDem: '47' });
  await spend(write('FinalityCommitmentRecord', 1));
  paid = true;
  await spend(write('SettlementEvidence', 2, 'pay-dem'));
  await spend(write('Deliverable', 3));
  await spend(write('SettlementEvidence', 4, 'deliver-storage-program'));
  const counted = { writes: 22, totalOs: 1100n * DEM };
  assert.deepEqual(await heldAfterRestart(evidencePath), counted);
  const vet = (index) => requestFor({ artifactKind: 'CompositeVerificationRecord', job: jobNumber(index), nonce: 5 + index, rpcFeeDem: '47' });
  const waits = (detail) => ({ code: 'operator_closing', detail });
  await spend(vet(1));
  assert.deepEqual(await heldAfterRestart(evidencePath), counted);
  await assert.rejects(approver({ maxWritesPerHour: 18 })(vet(2)), waits('hourly-write-limit'));
  await assert.rejects(approver({ maxTotalOsPerHour: '949999999999' })(vet(2)), waits('hourly-dem-limit'));
  await spend(vet(2), approver({ maxWritesPerHour: 21 }));
  await spend(vet(3), approver({ maxTotalOsPerHour: '1099999999999' }));
  assert.deepEqual(await heldAfterRestart(evidencePath), counted);
  await spend(vet(9));
  assert.equal(await startOf(admission, 9), null);
  const rows = withContextHolds(parsePolicyLedger(await readFile(evidencePath, 'utf8')).rows);
  assert.deepEqual(heldPolicyBudget(rows, T0, 'before'), { writes: 22, totalOs: 1100n * DEM });
  assert.deepEqual(heldPolicyBudget(rows, T0, 'after'), { writes: 3, totalOs: 150n * DEM });
});

test('a twelve-write unpaid share fits six two-Vet holds and a 96 DEM share refuses one', async (t) => {
  const narrow = createSellerContextAdmission({ evidencePath: await ledgerPath(t), sellerApproval: { mode: 'policy', maxTotalOsPerHour: '96000000000' }, now: () => T0 });
  assert.equal(await startOf(narrow, 0), 'hourly-dem-limit', 'a 96 DEM share cannot hold 100 DEM');
  const evidencePath = await ledgerPath(t);
  const admission = createSellerContextAdmission({ evidencePath, sellerApproval: { mode: 'policy', maxWritesPerHour: 15 }, now: () => T0 });
  assert.equal(await startOf(admission, 0), null, 'the configured hour holds 100 DEM');
  assert.equal((await heldAfterRestart(evidencePath)).totalOs, 100n * DEM);
  for (let index = 1; index < 6; index++) assert.equal(await startOf(admission, index), null, `start ${index + 1} fits`);
  assert.deepEqual(await heldAfterRestart(evidencePath), { writes: 12, totalOs: 600n * DEM }, 'six holds fill the unpaid share');
  assert.match(await startOf(admission, 6), /^hourly-/, 'the seventh hold exceeds the unpaid share');
});

test('ADMISSION.md states the 50 DEM and 1,200 DEM defaults', async () => {
  const text = await readFile(new URL('../ADMISSION.md', import.meta.url), 'utf8');
  const dem = (os) => (BigInt(os) / DEM).toLocaleString('en-US');
  assert.ok(text.includes(`${dem(SELLER_POLICY_DEFAULTS.maxTotalOsPerHour)} DEM`), 'the hourly default');
  assert.ok(text.includes(`${dem(SELLER_POLICY_DEFAULTS.maxWriteTotalOs)} DEM`), 'the per-write default');
  assert.ok(!text.includes('96 DEM'), 'the earlier hourly figure is gone');
});

test('a restart between the two-Vet hold and either write keeps the outstanding debit charged under the new defaults; an unknown write frees no budget and admits no second hold', async (t) => {
  const evidencePath = await ledgerPath(t);
  assert.equal(await startOf(createSellerContextAdmission({ evidencePath, sellerApproval: { mode: 'policy' }, now: () => T0 }), 0), null);
  assert.deepEqual(await heldAfterRestart(evidencePath), { writes: 2, totalOs: 100n * DEM }, 'the restart still charges both writes at the new per-write limit');
  const vetRequest = requestFor({ artifactKind: 'CompositeVerificationRecord', job: jobNumber(0) });
  const reopened = createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath, now: () => T0, sellerApproval: { mode: 'policy' },
    policy: policyInputs(() => ({ ...paidJob(), jobId: jobNumber(0), paymentObserved: false, paymentTxRef: null, prePaymentOpen: true })) });
  const approval = composeSellerApproval({ mode: 'policy', policy: reopened, manual: async () => true });
  assert.equal(await approval(vetRequest), true);
  assert.equal(await approval.confirm(confirmationFor(vetRequest)), true);
  await approval.settle(vetRequest, 'unknown');
  assert.equal((await heldAfterRestart(evidencePath)).writes, 2, 'after a restart the unknown write and the unused slot are both still counted');
  const admission = createSellerContextAdmission({ evidencePath, sellerApproval: { mode: 'policy' }, now: () => T0 });
  let admitted = 0;
  while (await startOf(admission, admitted + 1) === null) admitted++;
  assert.equal(admitted, 9, 'nine more starts fit beside the first and the unknown write keeps its place');
});

test('with twelve writes before payment a restart between the two-Vet hold and either write keeps the outstanding debit charged at the fee cap; an unknown write frees no budget and admits no second hold', async (t) => {
  const evidencePath = await ledgerPath(t);
  assert.equal(await startOf(createSellerContextAdmission({ evidencePath, sellerApproval: { mode: 'policy', maxWritesPerHour: 15 }, now: () => T0 }), 0), null);
  assert.deepEqual(await heldAfterRestart(evidencePath), { writes: 2, totalOs: 100n * DEM }, 'the restart still charges both writes at the new per-write limit');
  const vetRequest = requestFor({ artifactKind: 'CompositeVerificationRecord', job: jobNumber(0) });
  const reopened = createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath, now: () => T0, sellerApproval: { mode: 'policy', maxWritesPerHour: 15 },
    policy: policyInputs(() => ({ ...paidJob(), jobId: jobNumber(0), paymentObserved: false, paymentTxRef: null, prePaymentOpen: true })) });
  const approval = composeSellerApproval({ mode: 'policy', policy: reopened, manual: async () => true });
  assert.equal(await approval(vetRequest), true);
  assert.equal(await approval.confirm(confirmationFor(vetRequest)), true);
  await approval.settle(vetRequest, 'unknown');
  assert.equal((await heldAfterRestart(evidencePath)).writes, 2, 'after a restart the unknown write and the unused slot are both still counted');
  const admission = createSellerContextAdmission({ evidencePath, sellerApproval: { mode: 'policy', maxWritesPerHour: 15 }, now: () => T0 });
  let admitted = 0;
  while (await startOf(admission, admitted + 1) === null) admitted++;
  assert.equal(admitted, 5, 'five more holds fit alongside the unknown write and unused slot');
});

test('a sign authorization ends a commitment wait so a later full hour records its own notice', async t => {
  let at = T0;
  const evidencePath = await ledgerPath(t);
  const policy = createExactOperatorApproval({ evidencePath, now: () => at, maxTotalOs: '50000000000',
    sellerApproval: { mode: 'policy', maxWritesPerHour: 1 },
    policy: policyInputs(jobId => ({ ...paidJob(), jobId, paymentObserved: false, paymentTxRef: null, prePaymentOpen: true })) });
  t.after(() => policy.stop());
  const approve = composeSellerApproval({ mode: 'policy', policy, manual: () => assert.fail('no manual approval') });
  const request = (job, nonce) => requestFor({ artifactKind: 'FinalityCommitmentRecord', job, nonce });
  const spend = async write => {
    assert.equal(await approve(write), true);
    assert.equal(await approve.confirm(confirmationFor(write)), true);
    await approve.settle(write, 'spent');
  };
  const wait = async nonce => assert.rejects(approve(request(JOBS[1], nonce)), { code: 'operator_closing', detail: 'hourly-write-limit' });
  await spend(request(JOBS[0], 1));
  await wait(2);
  await wait(2);
  at += 3_600_000;
  await spend(request(JOBS[1], 2));
  await wait(3);
  const lines = (await readFile(evidencePath, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.filter(row => row.policyReason === 'hourly-write-limit').map(row => row.recordedAt), [T0, at]);
});
