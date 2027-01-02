// The approval setting's default and the explicit modes it keeps, on the approvers themselves: an absent setting is seller policy
// with its frozen limits and its context checks, and explicit manual mode keeps its callback answers and its terminal refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash } from '@kynesyslabs/dacs';
import { address, artifactAuthority, buyer, deliveredHashFor, JOBS, PAYMENT_TX_REF, pin, requestFor, seller, sourceBinding, T0 } from './helpers/d5-policy-fixtures.mjs';

const { createExactOperatorApproval, createSellerContextAdmission, sellerApprovalSettings, SELLER_POLICY_DEFAULTS, SELLER_POLICY_MAX_WRITES } = await import('../src/devnet-demo/operator-approval.mjs');
const { sellerApprovalFromConfig, SELLER_APPROVAL_LEDGER_FILE } = await import('../src/cli/config.mjs');
const { createSellerApprovers } = await import('../src/cli/seller-approvers.mjs');
const { openApprovalChannel } = await import('../src/cli/approval-channel.mjs');
const { createOperatorBuyerAccess } = await import('../src/devnet-demo/buyer-access.mjs');
const { seller: fixtureSeller } = await import('./helpers/protocol-fixture.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');

const MAX_TOTAL_OS = '10000000000';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// A new private directory, removed after the test.
function privateDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-approval-default-')));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
const ledgerLines = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
// A paid purchase of the first fixture job, as the seller's records show it after the buyer's payment.
const paidPurchase = () => ({ jobId: JOBS[0], seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding, agreementHash: 'e'.repeat(64),
  amountOs: '1000000000', paymentObserved: true, paymentTxRef: { ...PAYMENT_TX_REF }, prePaymentOpen: false });
const policyInputs = { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, resolvePurchase: async () => paidPurchase(), paymentPhaseIndex: () => 2,
  deliveryPhaseIndex: () => 3, deliveredPayloadHash: deliveredHashFor };
// A promise with its resolver: `{ promise, resolve }`.
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

test('an absent approval setting selects frozen seller policy defaults and requires policy context', async (t) => {
  const settings = sellerApprovalSettings(undefined);
  assert.deepEqual(settings, { mode: 'policy', maxWriteTotalOs: '50000000000', maxWritesPerHour: 24, maxTotalOsPerHour: '1200000000000' });
  assert.deepEqual(settings, { mode: 'policy', ...SELLER_POLICY_DEFAULTS });
  assert.equal(Object.isFrozen(settings), true, 'the defaults are frozen');
  const evidencePath = join(privateDirectory(t), SELLER_APPROVAL_LEDGER_FILE);
  let asked = 0;
  const authorize = () => { asked += 1; return true; };
  assert.throws(() => createExactOperatorApproval({ maxTotalOs: MAX_TOTAL_OS, evidencePath, authorize, now: () => T0 }),
    /seller policy requires exact operator-owned purchase and source context/, 'without policy inputs the approver is refused, never manual');
  const approval = createExactOperatorApproval({ maxTotalOs: MAX_TOTAL_OS, evidencePath, authorize, policy: policyInputs, now: () => T0 });
  t.after(() => approval.stop());
  const request = requestFor();
  assert.equal(await approval(request), true, 'the policy approves a paid delivery write');
  assert.equal(asked, 0, 'nobody was asked');
  const [line] = ledgerLines(evidencePath).filter((entry) => typeof entry.reservationId === 'string');
  assert.equal(line.requestBytes, JSON.stringify(request), 'the sign line keeps the exact request bytes');
  assert.equal(line.approvalHash, sha256(line.requestBytes), 'and their SHA-256 hash');
});

test('explicit manual and configured policy settings retain their exact modes and limits', () => {
  const limits = { maxWriteTotalOs: '40000000000', maxWritesPerHour: 7, maxTotalOsPerHour: '300000000000' };
  for (const [key, value] of Object.entries(limits)) assert.notEqual(value, SELLER_POLICY_DEFAULTS[key], `${key} differs from its default`);
  assert.deepEqual(sellerApprovalSettings({ mode: 'manual' }), { mode: 'manual' });
  assert.deepEqual(sellerApprovalSettings({ mode: 'policy', ...limits }), { mode: 'policy', ...limits });
  for (const value of [{ mode: 'auto' }, { mode: 'MANUAL' }, { mode: 'off' }, {}, null]) {
    assert.throws(() => sellerApprovalSettings(value), /sellerApproval must name exact manual or policy mode/, JSON.stringify(value));
  }
  assert.deepEqual(sellerApprovalFromConfig({ sellerApproval: sellerApprovalSettings({ mode: 'manual' }) }), { mode: 'manual' });
  assert.deepEqual(sellerApprovalFromConfig({ sellerApproval: sellerApprovalSettings({ mode: 'policy', ...limits }) }), { mode: 'policy', ...limits });
});

test('absent context admission settings reserve policy capacity and refuse an exhausted budget', async (t) => {
  const evidencePath = join(privateDirectory(t), SELLER_APPROVAL_LEDGER_FILE);
  const admission = createSellerContextAdmission({ evidencePath, now: () => T0 });
  const effect = 'c'.repeat(64);
  assert.equal(await admission.reserve({ jobId: JOBS[0], effect, writes: SELLER_POLICY_MAX_WRITES, hold: 'TEST-hold-1' }), null, 'the first start is reserved');
  const holds = ledgerLines(evidencePath).filter((line) => line.event === 'hold');
  assert.deepEqual(holds.map(({ holdId, writes, totalOs }) => ({ holdId, writes, totalOs })),
    [{ holdId: 'TEST-hold-1', writes: SELLER_POLICY_MAX_WRITES, totalOs: SELLER_POLICY_DEFAULTS.maxWriteTotalOs }], 'one hold at the default per-write cap');
  const refusal = await admission.reserve({ jobId: JOBS[0], effect, writes: 1, hold: 'TEST-hold-2' });
  assert.equal(typeof refusal, 'string', 'a reservation past the budget is refused');
  assert.equal(ledgerLines(evidencePath).filter((line) => line.event === 'hold').length, 1, 'and holds nothing');
});

test('direct manual callback returns each exact answer unchanged to two concurrent requests', async (t) => {
  const evidencePath = join(privateDirectory(t), SELLER_APPROVAL_LEDGER_FILE);
  const first = requestFor(), second = requestFor({ nonce: 2 });
  const answers = new Map([[sha256(JSON.stringify(first)), deferred()], [sha256(JSON.stringify(second)), deferred()]]), asked = [];
  const manual = createExactOperatorApproval({ maxTotalOs: MAX_TOTAL_OS, evidencePath, sellerApproval: { mode: 'manual' }, now: () => T0,
    authorize: (record) => { asked.push(record.approvalHash); return answers.get(record.approvalHash).promise; } });
  t.after(() => manual.stop());
  const decided = [manual(first), manual(second)];
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual(asked.sort(), [...answers.keys()].sort(), 'both requests reached the callback, each with its own hash');
  const [firstHash, secondHash] = answers.keys();
  answers.get(secondHash).resolve(false);
  answers.get(firstHash).resolve(true);
  assert.deepEqual(await Promise.all(decided), [true, false], 'each answer is returned unchanged');
  const lines = ledgerLines(evidencePath);
  assert.deepEqual(lines.map(({ approvalHash, decision, requestBytes }) => [approvalHash, decision, sha256(requestBytes)]).sort(),
    [[firstHash, 'approved', firstHash], [secondHash, 'rejected', secondHash]].sort(), 'one exact line per answer');
});

test('a failed seller approver construction closes the approval channel it opened', async (t) => {
  const dataDirectory = privateDirectory(t);
  const inputs = (claim) => ({ config: { sellerApproval: sellerApprovalFromConfig({ sellerApproval: null }) }, dataDirectory, claim, listing: fixtureListing(fixtureSeller, { now: T0 }),
    buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: true }), sellerSessions: { durableSessionOf: () => null }, observePayment: () => null, artifactAuthority,
    manualApprovalSignal: new AbortController().signal, now: () => T0 });
  const opened = [];
  const openChannel = async (options) => { const channel = await openApprovalChannel(options); opened.push({ options, channel }); return channel; };
  await assert.rejects(createSellerApprovers({ ...inputs('TEST-not-a-claim'), openChannel }), /claim/i, 'the policy approver refuses a claim it cannot address');
  assert.equal(opened.length, 1, 'the channel was opened once, before the approvers');
  const [{ options, channel }] = opened;
  assert.equal(options.dataDirectory, dataDirectory);
  assert.equal(typeof options.signal?.aborted, 'boolean', 'with the manual approval signal');
  await channel.closed;
  assert.equal(channel.endSignal.aborted, true, 'the failed construction closed the channel it opened');
  await assert.rejects(channel.authorize({ approvalHash: 'a'.repeat(64), request: {} }), (error) => error.detail === 'stopped', 'which refuses a later ask as stopped');
  const approvers = await createSellerApprovers({ ...inputs(fixtureSeller.claim), openChannel });
  assert.equal(opened.length, 2, 'a later construction in the same directory opens its own channel');
  assert.equal(opened[1].channel.endSignal.aborted, false, 'and keeps it open');
  await approvers.stop();
  assert.equal(approvers.approve.endSignal.aborted, true, 'and its stop closes it');
});

test('the CLI infers RFQ from the listing and requires positive authority before and after commitment', async (t) => {
  const { claim, address: walletAddress } = fixtureSeller, jobId = JOBS[0], calls = [];
  const listing = fixtureListing(fixtureSeller, { now: T0,
    pricing: { kind: 'negotiable', bandCenter: { currency: 'DEM', amount: '2.5' }, minPct: 20, maxPct: 12 },
    pipeline: [{ kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
      { kind: 'commit-payee-bound-agreement' }, { kind: 'pay-dem', parameters: { rail: 'demos-native:DEM' } },
      { kind: 'deliver-storage-program' }] });
  const listingRef = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  const agreement = { jobId, listingRef, derivedFromPattern: 'rfq', terms: { price: { currency: 'DEM', amount: '2.3' } },
    parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: claim }] };
  const agreementHash = contentHash(agreement), session = { jobId, agreementHash, buyerBundle: { presentedBy: buyer } };
  const request = () => requestFor({ artifactKind: 'FinalityCommitmentRecord', job: jobId, writer: claim, walletAddress,
    artifact: { listingRef, agreementHash, pattern: 'rfq', parties: [buyer, claim], signature: { algorithm: 'ed25519', signer: claim, value: 'A'.repeat(86) } } });
  const approvers = await createSellerApprovers({ config: { sellerApproval: { mode: 'policy' } }, dataDirectory: privateDirectory(t),
    claim, listing, artifactAuthority, manualApprovalSignal: new AbortController().signal, now: () => T0,
    openChannel: async () => ({ authorize: () => { calls.push('manual'); return false; }, close() {} }),
    sellerSessions: { durableSessionOf: () => session }, buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: true }),
    resolveLocalAgreement: () => { calls.push('local'); return { agreement, agreementHash, chainIdentity: sourceBinding.chainIdentity }; },
    talkAllowed: () => { calls.push('talk'); return false; },
    verifyCommitment: () => { calls.push('verify'); return { valid: 'true', chainIdentity: sourceBinding.chainIdentity }; },
    observePayment: () => { calls.push('observe'); } });
  try {
    approvers.bindSourceBinding(sourceBinding);
    assert.equal(await approvers.approve(request()), false);
    assert.deepEqual(calls.splice(0), ['local', 'talk']);
    Object.assign(session, { agreement, commitment: { record: { pattern: 'rfq' } } });
    assert.equal(await approvers.approve(request()), false);
    assert.deepEqual(calls, ['local', 'verify']);
  } finally { await approvers.stop(); }
});

test('a failed seller approver construction in manual mode closes its channel and keeps the original error', async (t) => {
  const dataDirectory = privateDirectory(t);
  const opened = [];
  const openChannel = async (options) => { const channel = await openApprovalChannel(options); opened.push(channel); return channel; };
  const refusal = new Error('TEST-listing-refused');
  const listing = new Proxy({}, { get() { throw refusal; } });
  await assert.rejects(createSellerApprovers({ config: { sellerApproval: { mode: 'manual' } }, dataDirectory, claim: fixtureSeller.claim, listing, buyerAccess: null,
    sellerSessions: { durableSessionOf: () => null }, observePayment: () => null, artifactAuthority, manualApprovalSignal: new AbortController().signal, now: () => T0, openChannel }),
  (error) => error === refusal, 'the construction error itself is rejected');
  assert.equal(opened.length, 1);
  await opened[0].closed;
  assert.equal(opened[0].endSignal.aborted, true, 'the channel is closed');
});

test('a refused approval channel rejects its own error and builds no approver', async (t) => {
  const dataDirectory = privateDirectory(t);
  const refusal = new Error('TEST-channel-refused');
  let calls = 0;
  const openChannel = async () => { calls += 1; throw refusal; };
  await assert.rejects(createSellerApprovers({ config: { sellerApproval: { mode: 'policy' } }, dataDirectory, claim: 'TEST-not-a-claim', openChannel }), (error) => error === refusal);
  assert.equal(calls, 1);
  assert.equal(existsSync(join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE)), false, 'no ledger was created');
});

test('a direct manual approver without a callback or interactive terminal refuses before a decision', async (t) => {
  assert.notEqual(process.stdin.isTTY === true && process.stderr.isTTY === true, true, 'this test runs without an interactive terminal');
  const evidencePath = join(privateDirectory(t), SELLER_APPROVAL_LEDGER_FILE);
  const manual = createExactOperatorApproval({ maxTotalOs: MAX_TOTAL_OS, evidencePath, sellerApproval: { mode: 'manual' }, now: () => T0 });
  t.after(() => manual.stop());
  await assert.rejects(manual(requestFor()), /exact seller approval requires an interactive TTY/);
  assert.deepEqual(ledgerLines(evidencePath), [], 'no decision line');
});
