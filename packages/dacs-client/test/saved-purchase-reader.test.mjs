import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { contentHash } from '@kynesyslabs/dacs';
import { bindHostStop } from '../src/host-stop.mjs';
import { createPublicPurchaseService } from '../src/purchases.mjs';
import {
  OperationError,
  TWO_SIDED_PURCHASE_SCHEMA as PURCHASE_STATE_SCHEMA,
  createCoordinateStore,
  createLocalPurchaseAccount,
  createPurchaseOperations,
  createSavedPurchaseReader,
  createSqlitePurchaseStore,
} from '../src/index.mjs';

const requirement = { requirementVersion: '1', required: [], preferredPresentation: 'any' };

// The display shows two-sided orders only.
function makeFixture(t, { status = 'awaiting_approval', stage = 'identity', twoSided = true } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(PURCHASE_STATE_SCHEMA);
  const store = createSqlitePurchaseStore();
  let clock = Date.now();
  const now = () => clock;
  const wallet = '0x' + '11'.repeat(32);
  const payee = '0x' + '22'.repeat(32);
  const jobId = '01MAQVMWTV5KAR0H50655FG71K';
  const chainIdentity = '44'.repeat(32);
  const accounts = createLocalPurchaseAccount({ db, store, wallet, now });
  const ops = createPurchaseOperations({ db, store, handoffSecret: randomBytes(32).toString('hex'), handoffTtlMs: 60_000, now });
  const coordinates = createCoordinateStore({ db, store, now });
  const terms = {
    buyer: { accountId: accounts.accountId, wallet },
    seller: { claim: `did:demos:agent:${payee.slice(2)}`, payee },
    domain: { chainIdentity, mode: 'public-chain-read' },
    listing: { listingId: 'l1', version: 1, contentHash: '33'.repeat(32) },
    price: { amountOs: '100', amount: '0.0000001' },
    network: 'demos-testnet',
    rail: 'DEM',
    protocol: { jobId, wireProfile: { id: 'dacs-testnet-tp1', revision: 'v1', base: 'a'.repeat(40), pinVersion: 'v1', chainIdentity },
      ...(twoSided && { partyCheck: 'two-sided', requirement, requirementHash: contentHash(requirement) }) },
  };
  const created = ops.createIdempotent({
    accountId: accounts.accountId, kind: 'purchase', idempotencyKey: 'k1', request: { listingId: 'l1' },
    status, subjectId: 's1', terms, termsHash: contentHash(terms),
    state: { protocol: { stage } }, expiresAt: new Date(now() + 60_000).toISOString(), jobId,
  });
  const stopped = () => true;
  const baseOptions = {
    db, store, coordinates, accounts, ops, now, stopped,
    config: { publicOrigin: 'https://approval.example', demAmountEncoding: 'os-string' },
    purposes: { APPROVE_PURCHASE: 'approve-purchase' }, networkName: 'testnet',
  };
  return {
    db, store, accounts, ops, coordinates, created, jobId, baseOptions, stopped,
    advanceClock(ms) { clock += ms; },
  };
}

test('createSavedPurchaseReader reads display without admission and ignores admission option', t => {
  const f = makeFixture(t);
  let admissionCalls = 0;
  const reader = createSavedPurchaseReader({
    ...f.baseOptions,
    admission: { binding: {}, currentLocal() { admissionCalls++; throw new Error('must not be called'); } },
  });
  const eventsBefore = f.ops.history(f.created.operation.id).length;
  const display = reader.status(f.accounts.accountId, f.created.operation.id, f.created.handoffToken, 'display');
  assert.equal(display.format, 'purchase-display/v1');
  assert.equal(display.operationId, f.created.operation.id);
  assert.equal(display.jobId, f.jobId);
  assert.equal(display.account, f.accounts.accountId);
  assert.equal(display.status, 'awaiting_approval');
  assert.equal(display.review, null);
  assert.equal(admissionCalls, 0);
  assert.equal(f.ops.history(f.created.operation.id).length, eventsBefore);
  assert.throws(() => createSavedPurchaseReader(null), { name: 'TypeError', message: 'saved_reader_options_invalid' });
  assert.throws(() => createSavedPurchaseReader({ ...f.baseOptions, passiveOnly: false }), { name: 'TypeError', message: 'passive_only_invalid' });
});

test('display read shows an ended link with and without a payment out, and refuses a wrong link', t => {
  const unpaid = makeFixture(t, { status: 'awaiting_approval' });
  const unpaidReader = createSavedPurchaseReader(unpaid.baseOptions);
  assert.equal(unpaidReader.status(unpaid.accounts.accountId, unpaid.created.operation.id, unpaid.created.handoffToken, 'display').operationId, unpaid.created.operation.id);
  unpaid.advanceClock(120_000);
  const ended = unpaidReader.status(unpaid.accounts.accountId, unpaid.created.operation.id, unpaid.created.handoffToken, 'display');
  assert.equal(ended.status, 'awaiting_approval');
  assert.equal(ended.review, null);
  assert.throws(() => unpaidReader.status(unpaid.accounts.accountId, unpaid.created.operation.id, 'wrong', 'display'),
    err => err instanceof OperationError && err.code === 'not_found');

  for (const status of ['payment_handoff', 'broadcast_reported', 'payment_uncertain']) {
    const paid = makeFixture(t, { status });
    const paidReader = createSavedPurchaseReader(paid.baseOptions);
    paid.advanceClock(120_000);
    const display = paidReader.status(paid.accounts.accountId, paid.created.operation.id, paid.created.handoffToken, 'display');
    assert.equal(display.format, 'purchase-display/v1');
    assert.equal(display.operationId, paid.created.operation.id);
    assert.equal(display.status, status);
    assert.equal(display.review, null);
  }

  // An ordinary order answers as before: its ended link is refused.
  const ordinary = makeFixture(t, { twoSided: false }), { operation, handoffToken } = ordinary.created;
  ordinary.advanceClock(120_000);
  assert.throws(() => createSavedPurchaseReader(ordinary.baseOptions).status(ordinary.accounts.accountId, operation.id, handoffToken, 'display'),
    err => err instanceof OperationError && err.code === 'not_found');
});

const notFound = err => err instanceof OperationError && err.code === 'not_found';

test('the host reader shows its own cold order without a link and changes nothing', t => {
  const f = makeFixture(t), id = f.created.operation.id, account = f.accounts.accountId;
  const reader = createSavedPurchaseReader(f.baseOptions);
  f.advanceClock(120_000);
  const saved = f.db.prepare('SELECT * FROM operations').all(), events = f.ops.history(id);
  const display = reader.status(account, id, undefined, 'display');
  assert.equal(display.operationId, id);
  assert.equal(display.status, 'awaiting_approval');
  assert.equal(display.review, null);
  assert.ok(!display.actions.some(a => a.startsWith('review')));
  assert.ok(!JSON.stringify(display).includes(f.created.handoffToken));
  assert.deepEqual(f.db.prepare('SELECT * FROM operations').all(), saved);
  assert.deepEqual(f.ops.history(id), events);
});

test('a cold order stays refused for other accounts, ordinary orders, wrong links and the passive service', t => {
  const f = makeFixture(t), id = f.created.operation.id, account = f.accounts.accountId;
  const reader = createSavedPurchaseReader(f.baseOptions);
  for (const args of [['foreign', id, undefined, 'display'], [account, 'pur_unknown', undefined, 'display'], [account, id, 'wrong', 'display'],
    [account, id, null, 'display'], [account, id, undefined, 'raw'], [account, id, undefined, 'display', 1], [account, id], [null, id, undefined, 'display']]) {
    assert.throws(() => reader.status(...args), notFound);
  }
  assert.throws(() => createPublicPurchaseService({ ...f.baseOptions, passiveOnly: true }).status(account, id, undefined, 'display'), notFound);
  const ordinary = makeFixture(t, { twoSided: false });
  assert.throws(() => createSavedPurchaseReader(ordinary.baseOptions).status(ordinary.accounts.accountId, ordinary.created.operation.id, undefined, 'display'), notFound);
});

test('createSavedPurchaseReader exposes no signing, sending, or write surface even when given a protocol', t => {
  const f = makeFixture(t);
  const unused = () => { throw new Error('unexpected effect'); };
  const protocol = { vetStep: unused, twoSidedStep: unused, assertBuyerAccess() {} };
  bindHostStop(protocol, f.stopped);
  const reader = createSavedPurchaseReader({
    ...f.baseOptions,
    protocol,
    chain: { observePassiveTransfer: unused, getTransactionFees: unused },
    verifier: { verify: unused },
    challenges: { issue: unused, verifyAndConsume: unused },
  });
  assert.equal(Object.isFrozen(reader), true);
  assert.equal(reader.actionsAdmitted, false);
  assert.deepEqual(Object.keys(reader).sort(), ['actionsAdmitted', 'planRunning', 'portalEvidence', 'portalOperation', 'readSavedDelivery', 'status']);
  assert.equal(typeof reader.readSavedDelivery, 'function');
  for (const forbidden of [
    'prepare', 'issueApprovalChallenge', 'approve', 'prepareHandoff', 'nativePaymentLane',
    'reportWalletResult', 'cancel', 'closeBeforePayment', 'acknowledgePaidOrders',
    'settleRetainedAgreement', 'settleRetainedPayment', 'retireUnsentAgreementPlan',
    'agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation',
    'agreementIdentityAccept', 'agreementContextAccept', 'vetStep', 'agreementPlan',
    'agreementSubmit', 'completionRequest', 'completionCountersign', 'protocolRecheck',
    'sendApprovedStep', 'readApprovalPrompt', 'verifyDeal',
    'verifyDealPassive', 'nativePaymentLaneRead',
  ]) {
    assert.equal(reader[forbidden], undefined, `expected ${forbidden} to be absent`);
  }
});
