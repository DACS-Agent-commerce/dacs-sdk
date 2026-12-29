// The manual operator approver records and returns approval only for the exact
// request bytes the operator was asked about. If the caller's request changes
// while the answer is pending, the approval is refused; on approval the request
// is frozen, as the seller package's approver does.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { canonicalize, contentHash, finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { createExactOperatorApproval, OPERATOR_CLOSING } from '../src/devnet-demo/operator-approval.mjs';

const MAX_TOTAL_OS = '4000000000', DECLARED_OS = '1000000000', FAR_ABOVE_LIMIT_OS = '900000000000000';
const requestOf = () => ({ method: 'sendTransaction', address: '0x' + '1'.repeat(64), purpose: 'store a record',
  content: { jobId: 'TEST-job', debit: { totalOs: DECLARED_OS, note: 'test debit' } } });

let directory, evidencePath;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'client-approval-bytes-')); evidencePath = join(directory, 'evidence', 'approvals.jsonl'); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

const approverFor = (authorize, extra = {}) => createExactOperatorApproval({ maxTotalOs: MAX_TOTAL_OS, evidencePath, authorize, ...extra });
const evidenceLines = () => existsSync(evidencePath) ? readFileSync(evidencePath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
const assertRefusedWithoutApprovalLine = (request, originalBytes) => {
  const lines = evidenceLines();
  assert.equal(lines.some((line) => line.decision === 'approved'), false);
  assert.deepEqual(lines.map((line) => [line.decision, line.requestBytes, line.address]), [['rejected', originalBytes, JSON.parse(originalBytes).address]]);
  assert.equal(Object.isFrozen(request), false);
  assert.equal(Object.isFrozen(request.content.debit), false);
};

test('a callback that raises the total on the caller request while the answer is pending is refused', async () => {
  const request = requestOf(), originalBytes = JSON.stringify(request);
  const approve = approverFor(async () => { request.content.debit.totalOs = FAR_ABOVE_LIMIT_OS; return true; });
  assert.equal(await approve(request), false);
  assertRefusedWithoutApprovalLine(request, originalBytes);
});

test('code running while the answer is pending that changes the caller request is refused', async () => {
  const request = requestOf(), originalBytes = JSON.stringify(request);
  let reachAnswer;
  const asked = new Promise((resolveAsked) => { reachAnswer = resolveAsked; });
  const approve = approverFor(() => new Promise((resolveAnswer) => reachAnswer(resolveAnswer)));
  const deciding = approve(request);
  const resolveAnswer = await asked;
  request.address = '0x' + '2'.repeat(64);
  resolveAnswer(true);
  assert.equal(await deciding, false);
  assertRefusedWithoutApprovalLine(request, originalBytes);
});

test('an unchanged request is approved, recorded with its exact bytes and frozen', async () => {
  const request = requestOf(), originalBytes = JSON.stringify(request);
  const approve = approverFor(async () => true);
  assert.equal(await approve(request), true);
  assert.deepEqual(evidenceLines().map((line) => [line.decision, line.requestBytes]), [['approved', originalBytes]]);
  assert.equal(Object.isFrozen(request), true);
  assert.equal(Object.isFrozen(request.content), true);
  assert.equal(Object.isFrozen(request.content.debit), true);
});

test('editing only the clone given to the callback still approves and freezes the caller request', async () => {
  const request = requestOf(), originalBytes = JSON.stringify(request);
  const approve = approverFor(async ({ request: shown }) => { shown.content.debit.totalOs = FAR_ABOVE_LIMIT_OS; return true; });
  assert.equal(await approve(request), true);
  assert.deepEqual(evidenceLines().map((line) => [line.decision, line.requestBytes]), [['approved', originalBytes]]);
  assert.equal(request.content.debit.totalOs, DECLARED_OS);
  assert.equal(Object.isFrozen(request.content.debit), true);
});

test('a callback answer of false is recorded as rejected and leaves the request unfrozen', async () => {
  const request = requestOf(), originalBytes = JSON.stringify(request);
  const approve = approverFor(async () => false);
  assert.equal(await approve(request), false);
  assertRefusedWithoutApprovalLine(request, originalBytes);
});

test('a request over the operator budget is refused without asking', async () => {
  const request = requestOf();
  request.content.debit.totalOs = FAR_ABOVE_LIMIT_OS;
  let asked = false;
  const approve = approverFor(async () => { asked = true; return true; });
  assert.equal(await approve(request), false);
  assert.equal(asked, false);
  assert.equal(existsSync(evidencePath), false);
  assert.equal(Object.isFrozen(request), false);
});

test('a stop while the answer is pending still ends with operator_closing and records nothing', async () => {
  const request = requestOf(), stop = new AbortController();
  let askedResolve;
  const asked = new Promise((resolveAsked) => { askedResolve = resolveAsked; });
  const approve = approverFor(() => { askedResolve(); return new Promise(() => {}); }, { signal: stop.signal });
  const deciding = approve(request);
  await asked;
  stop.abort();
  await assert.rejects(deciding, { code: OPERATOR_CLOSING });
  assert.equal(existsSync(evidencePath), false);
  assert.equal(Object.isFrozen(request), false);
});

// Policy mode: a buyer's source binding must share only the network,
// chain identity, pin version and binding version with the seller's.
const POLICY_JOB_ID = '01M4GJE5V777F9AH9SF0QBCKGF';
const SELLER_KEY = 'a'.repeat(64), SELLER_ADDRESS = '0x' + SELLER_KEY, SELLER = `did:demos:agent:${SELLER_KEY}`;
const BUYER = `did:demos:agent:${'b'.repeat(64)}`;
const LISTING_PIN = Object.freeze({ listingId: 'test-listing', version: '1' });
const SELLER_BINDING = Object.freeze({ network: 'devnet', chainIdentity: 'c'.repeat(64), pinVersion: '1', bindingVersion: '1',
  endpoint: 'https://seller.example/rpc', transportAuthority: 'seller-transport', bindingId: 'seller-binding' });

const policyRequestOf = () => {
  const logicalAddress = finalityCommitmentAddress(POLICY_JOB_ID), programName = logicalAddress.replace(/:/g, '%3A');
  const storageAddress = 'stor-' + '0'.repeat(40), artifactKind = 'FinalityCommitmentRecord';
  const artifact = { jobId: POLICY_JOB_ID, note: 'policy binding test' };
  const exactStorageBytes = JSON.stringify(artifact), hash = contentHash(artifact);
  const envelopeHash = createHash('sha256').update(canonicalize(artifact)).digest('hex');
  const exactCreate = JSON.stringify({ operation: 'CREATE_STORAGE_PROGRAM', storageAddress, programName, salt: '', data: artifact, encoding: 'json',
    acl: { mode: 'public' }, storageLocation: 'onchain', metadata: { logicalAddress, artifactKind, contentHash: hash, envelopeHash, networkBinding: { ...SELLER_BINDING } } });
  return { method: 'sendTransaction', address: SELLER_ADDRESS, purpose: 'store a finality commitment', content: {
    kind: 'devnet-demo-artifact-storage-create', action: 'immutable DACS storage anchor CREATE', artifactKind, jobId: POLICY_JOB_ID,
    owner: SELLER, wallet: SELLER_ADDRESS, logicalAddress, storageAddress, programName, contentHash: hash,
    contentHashProfile: 'SDK CF-1 signed scope (top-level signature/signatures omitted)', envelopeHash,
    storageBytes: Buffer.byteLength(exactStorageBytes), exactStorageBytes, exactCreate, nonce: 1, timestamp: 1,
    debit: { storageFeeDem: '1', sellerAmountDem: '0', sdkGasDem: '1', networkFeeDem: '1', rpcFeeDem: '1', additionalFeeDem: '0', totalDem: '4', totalOs: '4000000000', note: 'test debit' },
    network: SELLER_BINDING.network, chainIdentity: SELLER_BINDING.chainIdentity, networkBinding: { ...SELLER_BINDING }, evidence: 'test evidence', sending: 'test sending' } };
};

const policyApproverFor = (buyerBinding) => createExactOperatorApproval({ maxTotalOs: MAX_TOTAL_OS, evidencePath, authorize: async () => true,
  sellerApproval: { mode: 'policy' }, sellerNotice: () => null,
  policy: { address: SELLER_ADDRESS, seller: SELLER, sourceBinding: SELLER_BINDING, listingPin: () => ({ ...LISTING_PIN }),
    resolvePurchase: (jobId) => ({ jobId, seller: SELLER, buyer: BUYER, listingPin: { ...LISTING_PIN }, sourceBinding: buyerBinding,
      agreementHash: 'd'.repeat(64), amountOs: '1000000000', paymentObserved: false, prePaymentOpen: true }) } });

test('policy mode approves a buyer binding that shares the tuple but differs in its own members', async () => {
  const buyerBinding = { ...SELLER_BINDING, endpoint: 'https://buyer.example/rpc', transportAuthority: 'buyer-transport', bindingId: 'buyer-binding' };
  const approve = policyApproverFor(buyerBinding);
  assert.equal(await approve(policyRequestOf()), true);
  const lines = evidenceLines();
  assert.equal(lines.some((line) => line.decision === 'approved'), true);
  assert.equal(lines.some((line) => line.decision === 'rejected'), false);
});

const withoutKey = (key) => { const binding = { ...SELLER_BINDING, endpoint: 'https://buyer.example/rpc' }; delete binding[key]; return binding; };
for (const [label, buyerBinding] of [
  ['a different network', { ...SELLER_BINDING, network: 'testnet' }],
  ['a different chain identity', { ...SELLER_BINDING, chainIdentity: 'e'.repeat(64) }],
  ['a different pin version', { ...SELLER_BINDING, pinVersion: '2' }],
  ['a different binding version', { ...SELLER_BINDING, bindingVersion: '2' }],
  ['a missing pin version', withoutKey('pinVersion')],
  ['an empty binding version', { ...SELLER_BINDING, bindingVersion: '' }],
]) {
  test(`policy mode refuses a buyer binding with ${label} as purchase`, async () => {
    const approve = policyApproverFor(buyerBinding);
    assert.equal(await approve(policyRequestOf()), false);
    const lines = evidenceLines();
    assert.equal(lines.some((line) => line.decision === 'approved'), false);
    const refused = lines.filter((line) => line.decision === 'rejected');
    assert.equal(refused.length, 1);
    assert.equal(refused[0].policyReason ?? refused[0].reason, 'purchase');
  });
}
