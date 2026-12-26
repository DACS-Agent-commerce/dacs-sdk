// An operator's yes to a held write that comes after another write took the wallet number, or after a limit was reached: nothing is
// signed on it, the write stays open, and it is decided and asked again with its new number and price once there is room. A no stays
// final. The first tests run the policy approver over one ledger file; the others run the production wallet session, its real ledger
// and journals and the port's own artifact anchor, and the last one the installed host with a buyer's own payment claims.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JOBS, LATE_YES, T0, approvalLedgerLines, killedSeller, openLines, openSignLineWorld, sellerFiles, writeKind } from './helpers/open-sign-line-world.mjs';
import { privateDataDirectory, replyTo, spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';
import { policyHostWorld } from './helpers/seller-policy-host-world.mjs';
import { address, artifactAuthority, buyer, deliveredHashFor, PAYMENT_TX_REF, pin, requestFor, seller, sourceBinding } from './helpers/d5-policy-fixtures.mjs';

const { composeSellerApproval, createExactOperatorApproval, parsePolicyLedger } = await import('../src/devnet-demo/operator-approval.mjs');

const HOUR_MS = 3_600_000;
const WORLD_TEST_TIMEOUT_MS = 300_000;
const TOLD = 'seller-policy-held-write not signed for now: ';
// Below the 4 DEM of one fixture write, so the policy holds each paid write for the operator.
const FEE_CAP = { maxWriteTotalOs: '3000000000' };

// Re-reads `check` after each turn of the event loop until it holds; only the test's own timeout ends the wait.
async function waitUntil(check, signal) {
  while (!check()) {
    if (signal.aborted) throw new Error('TEST the wait was aborted');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// The reasons this process told its operator for held writes that are not signed for now.
function toldOf(t) {
  const written = [], write = process.stderr.write;
  t.mock.method(process.stderr, 'write', function capture(text, ...rest) { written.push(String(text)); return Reflect.apply(write, this, [text, ...rest]); });
  return () => written.filter((line) => line.startsWith(TOLD)).map((line) => JSON.parse(line.slice(TOLD.length)));
}

// One approval ledger with a policy approver under `limits` that asks an operator, and `other`, an approver with the default limits over
// the same file, as another process would hold it. `paid` says whether the buyer paid the jobs. `answer(request)` is the operator's.
function ledgerPair(t, { limits, paid = true, answer }, evidencePath = join(privateDataDirectory(t), 'approvals.jsonl')) {
  const clock = { at: T0 }, asked = [];
  const purchase = (jobId) => ({ jobId, seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding, agreementHash: 'e'.repeat(64),
    amountOs: '1000000000', paymentObserved: true, paymentTxRef: { ...PAYMENT_TX_REF }, prePaymentOpen: false });
  const approver = (limitsOf) => {
    const policy = createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath, now: () => clock.at, sellerApproval: { mode: 'policy', ...limitsOf },
      policy: { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, resolvePurchase: async (jobId) => (paid ? purchase(jobId) : null), paymentPhaseIndex: () => 2,
        deliveryPhaseIndex: () => 3, deliveredPayloadHash: deliveredHashFor } });
    t.after(() => policy.stop());
    return policy;
  };
  const policy = approver(limits), read = () => parsePolicyLedger(readFileSync(evidencePath, 'utf8'));
  const approve = composeSellerApproval({ mode: 'policy', policy, manual: async (request) => { asked.push(request); return answer(request, asked.length); } });
  return { policy, approve, asked, clock, approver, other: approver({}), attempts: () => [...read().attempts.values()].filter(({ request }) => request.content.artifactKind === 'Deliverable').map(({ outcome, reason }) => ({ outcome, reason })),
    signed: (jobId = JOBS[0]) => read().rows.filter((row) => row.signAuthorized && row.jobId === jobId && row.outcome !== 'released').map(({ request }) => request) };
}
// A write that `other` signs, with its operator's yes where its own limits hold it, and that then ends as `outcome` or stays open.
async function writeBy(other, request, outcome) {
  if ((await other.decide(request)).outcome === 'held') assert.equal(await other.authorizeHeld(request, true), 'signed');
  assert.equal(await other.settle(request, 'unknown'), undefined);
  if (outcome) await other.settle(request, outcome);
  return request;
}

const undecided = (reason) => ({ code: 'operator_closing', detail: reason });
for (const { what, reason, limits, before = 0, meanwhile = undecided(reason), during, free } of [
  { what: 'another write took the wallet number', reason: 'sign-authorization-open', limits: FEE_CAP, meanwhile: { code: 'approval_refused', reason: 'sign-authorization-open' },
    during: ({ other }) => writeBy(other, requestFor({ job: JOBS[1], nonce: 1 })), free: ({ other }, write) => other.settle(write, 'released') },
  { what: 'the hourly write limit was reached', reason: 'hourly-write-limit', limits: { ...FEE_CAP, maxWritesPerHour: 1 },
    during: ({ other }) => writeBy(other, requestFor({ job: JOBS[1], nonce: 2 }), 'spent'), free: ({ clock }) => { clock.at += HOUR_MS + 1; } },
  { what: 'the hourly DEM limit was reached', reason: 'hourly-dem-limit', limits: { ...FEE_CAP, maxTotalOsPerHour: '7000000000' },
    during: ({ other }) => writeBy(other, requestFor({ job: JOBS[1], nonce: 2 }), 'spent'), free: ({ clock }) => { clock.at += HOUR_MS + 1; } },
  { what: 'the job\'s write limit was reached', reason: 'job-write-limit', limits: FEE_CAP, before: 5,
    during: ({ other }) => writeBy(other, requestFor({ artifactKind: 'SettlementEvidence', phase: 'pay-dem', nonce: 2 })), free: ({ other }, write) => other.settle(write, 'released') },
]) test(`a yes to a paid delivery that comes after ${what} signs nothing and is not used later: nobody is asked while that lasts, and then the operator is asked again about the delivery's new number and price, which is signed once`, async (t) => {
  const told = toldOf(t);
  let taken;
  const pair = ledgerPair(t, { limits, answer: async (request, times) => { if (times === 1) taken = await during(pair); return true; } });
  for (let nonce = 10; nonce < 10 + before; nonce += 1) await writeBy(pair.other, requestFor({ artifactKind: 'SettlementEvidence', phase: 'pay-dem', nonce }), 'spent');
  const deliveries = () => pair.signed().filter(({ content }) => content.artifactKind === 'Deliverable');
  const first = requestFor({ nonce: 1 });
  await assert.rejects(pair.approve(first), undecided(reason));
  assert.deepEqual([deliveries(), pair.attempts()], [[], [{ outcome: 'released', reason: 'confirmation-refused' }]], 'nothing is signed and the hold has ended');
  assert.equal(await pair.policy.authorizeHeld(first, true), 'refused', 'the yes is used up');
  await assert.rejects(pair.approve(requestFor({ nonce: 1, rpcFeeDem: '1.5' })), meanwhile);
  assert.equal(pair.asked.length, 1, 'nobody is asked while there is no room');
  await free(pair, taken);
  const next = requestFor({ nonce: 3, rpcFeeDem: '1.5' });
  assert.equal(await pair.approve(next), true);
  assert.deepEqual(pair.asked.map(({ content }) => [content.nonce, content.debit.totalDem]), [[1, '4'], [3, '4.5']], 'the operator is asked about the new number and price');
  assert.deepEqual(deliveries(), [next], 'exactly the write the operator last said yes to is signed');
  assert.deepEqual(told(), [{ reason, jobId: JOBS[0], artifactKind: 'Deliverable' }], 'the operator is told once');
});

test('an operator\'s no to a held delivery is final, also when its wallet number was taken meanwhile', async (t) => {
  const pair = ledgerPair(t, { limits: FEE_CAP, answer: async () => { await writeBy(pair.other, requestFor({ job: JOBS[1], nonce: 1 })); return false; } });
  assert.equal(await pair.approve(requestFor({ nonce: 1 })), false);
  assert.deepEqual([pair.signed(), pair.attempts()], [[], [{ outcome: 'released', reason: 'manual-declined' }]]);
});

test('a pre-payment Vet waits without signing when the hour fills before the operator answers yes', async (t) => {
  const pair = ledgerPair(t, { limits: { maxWritesPerHour: 2 }, paid: false, answer: async () => {
    for (const nonce of [2, 3]) await writeBy(pair.other, requestFor({ artifactKind: 'CompositeVerificationRecord', job: JOBS[1], nonce }), 'spent');
    return true;
  } });
  await assert.rejects(pair.approve(requestFor({ artifactKind: 'CompositeVerificationRecord', nonce: 1 })), undecided('hourly-write-limit'));
  assert.deepEqual([pair.asked.length, pair.signed()], [1, []]);
});

test('two approvers over one ledger that get a yes for the same wallet number at once sign one delivery, and the other is asked again and signed once at the next number', async (t) => {
  const jobs = [JOBS[0], JOBS[1]], pair = ledgerPair(t, { limits: FEE_CAP, answer: () => true });
  let bothAsked, waiting = 0;
  const together = new Promise((resolve) => { bothAsked = resolve; }), asked = [];
  const approves = jobs.map(() => composeSellerApproval({ mode: 'policy', policy: pair.approver(FEE_CAP), manual: async ({ content }) => {
    asked.push([content.jobId, content.nonce]);
    waiting += 1;
    if (waiting === jobs.length) bothAsked();
    await together;
    return true;
  } }));
  const requests = jobs.map((job) => requestFor({ job, nonce: 1 }));
  const answers = await Promise.allSettled(requests.map((request, index) => approves[index](request)));
  const won = answers.findIndex(({ status }) => status === 'fulfilled'), lost = 1 - won;
  assert.deepEqual([answers[won]?.value, answers[lost]?.reason?.code, answers[lost]?.reason?.detail], [true, 'operator_closing', 'sign-authorization-open']);
  await approves[won].settle(requests[won], 'spent');
  const next = requestFor({ job: jobs[lost], nonce: 2 });
  assert.equal(await approves[lost](next), true);
  assert.deepEqual([asked.at(-1), jobs.map((job) => pair.signed(job).length)], [[jobs[lost], 2], [1, 1]]);
});

// The delivery of the first job, asked for until it is there: its answers, and the wallet's signatures and sends since the world began.
const deliver = (world) => writeKind(world, 'delivery');
const attemptEnded = ({ directory }) => approvalLedgerLines(directory).some((line) => line.attemptId && line.outcome === 'released');

test('a delivery whose wallet number another write took while the operator decided stays open, and is asked again and delivered once at the next number', { timeout: WORLD_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock), asked = [], told = toldOf(t);
  let taking;
  const world = await openSignLineWorld(t, files, { limits: { maxWriteTotalOs: LATE_YES.limits.maxWriteTotalOs }, reports: LATE_YES.reports, operator: async ({ content }) => {
    asked.push(content.nonce);
    if (asked.length > 1) return true;
    // Another job's payment evidence stands at the node's confirmation, its approval open, until this answer has reached the sign gate.
    replyTo(world.node, 'confirmTx', () => waitUntil(() => attemptEnded(files), t.signal).then(() => undefined));
    taking = writeKind(world, 'paymentEvidence', JOBS[1]);
    await waitUntil(() => openLines(files.directory).length === 1, t.signal);
    return true;
  } });
  const late = await deliver(world);
  assert.equal(late.status, 'indeterminate', late.reason);
  assert.match(late.reason, /^operator_closing: /);
  assert.deepEqual(told().map(({ reason }) => reason), ['sign-authorization-open']);
  await taking;
  world.node.reply = null;
  assert.equal((await deliver(world)).status, 'present');
  await deliver(world);
  assert.deepEqual([asked, world.sent(), signatures.length], [[1, 2], ['SettlementEvidence', 'Deliverable'], 2]);
});

test('a delivery that finds the hourly limit reached by a write that landed on its number while the operator decided stays open, and is asked again and delivered once when the hour has room', { timeout: WORLD_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t), signatures = await spyTransactionSignatures(t.mock), asked = [], told = toldOf(t), clock = { at: T0 };
  const world = await openSignLineWorld(t, files, { ...LATE_YES, now: () => clock.at, operator: async ({ content }) => {
    asked.push([content.jobId, content.nonce]);
    if (asked.length === 1) assert.equal((await writeKind(world, 'delivery', JOBS[1])).status, 'present');
    return true;
  } });
  const late = await deliver(world), waiting = await deliver(world);
  assert.deepEqual([late.status, waiting.status], ['indeterminate', 'indeterminate']);
  assert.deepEqual(told(), [{ reason: 'hourly-write-limit', jobId: JOBS[0], artifactKind: 'Deliverable' }]);
  assert.deepEqual([asked, world.sent()], [[[JOBS[0], 1], [JOBS[1], 1]], ['Deliverable']], 'nobody is asked again within the hour');
  clock.at += HOUR_MS + 1;
  assert.equal((await deliver(world)).status, 'present');
  await deliver(world);
  assert.deepEqual([asked.slice(2), world.sent(), signatures.length], [[[JOBS[0], 2]], ['Deliverable', 'Deliverable'], 2]);
});

test('a seller process killed right after a late yes ended its hold delivers once after the next start, on a new yes', { timeout: WORLD_TEST_TIMEOUT_MS }, async (t) => {
  const files = sellerFiles(t), asked = [];
  await killedSeller(t, files, 'late-yes', 'delivery');
  assert.deepEqual([openLines(files.directory).length, attemptEnded(files)], [0, true], 'the ledger ended the hold and nothing is open');
  const world = await openSignLineWorld(t, files, { ...LATE_YES, open: true, now: () => T0 + HOUR_MS + 1, operator: ({ content }) => { asked.push([content.jobId, content.nonce]); return true; } });
  assert.equal((await deliver(world)).status, 'present');
  await deliver(world);
  assert.deepEqual([asked, world.node.broadcasts.length], [[[JOBS[0], 2]], 2], 'one send in each process');
});

test('a delivery the operator refuses is refused for good: a repeat asks nobody and sends nothing', { timeout: WORLD_TEST_TIMEOUT_MS }, async (t) => {
  let asked = 0;
  const world = await openSignLineWorld(t, sellerFiles(t), { ...LATE_YES, operator: () => { asked += 1; return false; } });
  assert.deepEqual([(await deliver(world)).status, (await deliver(world)).status, asked, world.sent()], ['rejected', 'rejected', 1, []]);
});

test('a buyer whose paid order was approved too late for its wallet number claims again and gets the delivery once, on the operator\'s new yes', { timeout: 2 * WORLD_TEST_TIMEOUT_MS }, async (t) => {
  const asked = [], other = { policy: null, write: null };
  const host = await policyHostWorld(t, { limits: { maxWritesPerHour: 4 }, operator: async (request) => {
    const { artifactKind } = request.content;
    if (artifactKind !== 'Deliverable') return true;
    asked.push(request.content.nonce);
    if (asked.length > 1) return true;
    Object.assign(other, { policy: host.approver(), write: { ...structuredClone(request), purpose: 'TEST another write at the same number' } });
    return other.policy.prepare(other.write);
  } });
  const { job } = await host.commit();
  await host.pay([job]);
  // Three other payments and this job's payment evidence fill the paid hour.
  const prior = ledgerPair(t, { limits: {} }, host.ledgerPath).other;
  for (const nonce of [1, 2, 3]) {
    await writeBy(prior, requestFor({ job: JOBS[nonce], artifactKind: 'SettlementEvidence', phase: 'pay-dem', nonce }), 'spent');
  }
  const delivered = () => host.node.broadcasts.filter((tx) => tx.content.data[1].metadata.artifactKind === 'Deliverable').length;
  const late = await host.claim(job.jobId);
  assert.deepEqual([late.status, late.body.delivery?.status, asked.length, delivered()], [200, 'held', 1, 0], JSON.stringify(late.body).slice(0, 400));
  await other.policy.settle(other.write, 'released');
  const claimed = await host.claim(job.jobId);
  assert.deepEqual([claimed.body.delivery?.status, asked.length, delivered()], ['delivered', 2, 1], JSON.stringify(claimed.body).slice(0, 400));
});
