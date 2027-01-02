import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
// The retained module tuple must survive the same build's seller startup checks.
await import('../../../test/wire/privateProfile.mjs');
const { canonicalize, contentHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { completeWireEffect, DACS_SELLER_HTTP_PATHS: paths, inspectWireOperation, wireOperationBinding, wireOperationId } = await import('@kynesyslabs/dacs/wire');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { commitmentKey } = await import('../src/devnet-demo/commitment-window.mjs');
const { sweepCommitments, trackCommitments } = await import('../src/devnet-demo/commitment-close.mjs');
const { watchUnpaidCommitments } = await import('../src/devnet-demo/unpaid-commitment.mjs');
const { scriptedChain, WINDOW_BUILD } = await import('./helpers/asked-line-world.mjs');
const { createSellerTransportStore } = await import('./helpers/bound-transport-store.mjs');
const { buyerAdmission, saveBuyerAdmission, settledStart } = await import('./helpers/two-sided-order.mjs');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');
const { accountingFixture, BUYER, JOB, JOB2, PIN, SELLER, T0 } = await import('./helpers/reservation-accounting-fixture.mjs');

const buyer = BUYER.claim, seller = SELLER.claim, deadline = T0 + 1000;
const digest = value => sha256Hex(canonicalize(value));
const proposal = { status: 200, text: '{"proposal":"kept"}' };

// The store tests also exercise the accounting port independently of the disk wire journal.
function accountingPort(t, options) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-job-count-'));
  mkdirSync(join(dir, 'transport'), { mode: 0o700 });
  let time = T0, sequence = 0;
  const now = () => time, profile = FIXTURE_PROFILE, proposals = new Map();
  const open = () => createSellerTransportStore({ path: join(dir, 'transport', 'transport.sqlite'), now, ...options });
  let store = open();
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const payload = change => ({ version: '1', kind: 'request', method: 'POST', path: paths.proposals, buyer, seller, listingPin: PIN,
    nonce: Buffer.from(String(++sequence).padStart(24, '0')).toString('base64url'), profile, bodyHash: sha256Hex('{}'), expiresAt: time + 30000, ...change });
  const inspect = ({ path, jobId }) => (path === paths.proposals && proposals.get(jobId)) || { state: 'none' };
  function admit(payload) {
    const operationId = wireOperationId(payload), binding = wireOperationBinding(payload);
    const checked = { reserve() {
      const view = inspect(payload);
      if (view.state === 'none') return { state: 'new', operationId, jobId: payload.jobId, binding };
      assert.equal(binding, view.binding);
      return { state: 'completed', operationId, outcome: view.outcome };
    } };
    return { checked, payload, route: payload.path, operationId, keepProfile: profile };
  }
  return { payload, admit, now, inspect, setTime: value => { time = value; }, store: () => store,
    reserve: input => store.reservationAccounting.reserveAccounted(input),
    complete: ({ jobId, binding }, outcome) => proposals.set(jobId, { state: 'completed', binding, outcome }),
    reopen() { store.close(); store = open(); } };
}

// Supply the seller's recorded commitment and a complete history proof, as at the last sweep before compaction.
async function shop(t, fixture = accountingPort) {
  const orders = new Map(), rows = new Map(), answers = new Map();
  const node = scriptedChain({ number: 2, head: 216 });
  const pins = { endpoint: 'https://node.invalid', network: 'testnet', chainIdentity: node.identity };
  node.answer = (message, data) => {
    if (message === 'getBlockByNumber') return { number: data.blockNumber, status: 'confirmed', hash: node.blockHash(data.blockNumber),
      content: { timestamp: deadline, ordered_transactions: [] } };
  };
  const artifacts = {
    entries: async () => structuredClone([...rows]),
    get: async key => structuredClone(rows.get(key)),
    usage: describe => ({ rows: [...rows].map(([key, row]) => ({ key, facts: describe(key, structuredClone(row)) })) }),
  };
  let watch, payment;
  function inspectOperation(target) {
    if (target.path === paths.payments && payment?.jobId === target.jobId) return payment;
    if (target.path === paths.commitments && answers.has(target.jobId)) return answers.get(target.jobId);
    return f.inspect ? f.inspect(target) : inspectWireOperation(f.journal, target);
  }
  const f = await fixture(t, {
    buyerAdmission, maxJobs: 1, transportSubdir: 'transport', keepsPurchase: () => true,
    holdsPayment: () => false, retainsOrder: () => true, retainsUnfinishedWork: () => false,
    contextSessionState: ({ jobId }) => orders.has(jobId) ? 'aborted-by-self' : null,
    retainsCommitmentWork: job => orders.has(job) && !watch.ended(job),
    wireOperationView(target) {
      const view = inspectOperation(target);
      return target.path === paths.commitments && watch.ended(target.jobId) ? { ...view, closed: true } : view;
    },
  });
  const { profile } = f.payload();
  const agent = { durableSessionOf: job => orders.get(job), retainsPaymentWork: () => false, holdsRecordedPayment: () => false };
  const orderOf = jobId => ({ jobId, seller, buyer, listingPin: PIN, profile });
  const admissionRecord = jobId => settledStart(orderOf(jobId), T0);
  function open() {
    const { db, closeUnpaidOrder } = sellerStoreInternals(f.store());
    watch = watchUnpaidCommitments({ agent, db, admissionRecord, inspectOperation, profile, seller, now: f.now, held: () => true });
    closeUnpaidOrder(watch.lineFor);
    const session = { address: SELLER.address, artifactJournal: artifacts, transport: { pins, journal: { entries: async () => [], get: async () => undefined } } };
    trackCommitments({ session, claim: seller, chain: node.proof, stateLock: { held: () => true } });
  }
  open();
  const reserve = async (jobId, agreementHash) => f.reserve(await f.admit(f.payload({ jobId, agreementHash })));
  async function retire(jobId) {
    const agreement = { jobId, listingRef: PIN, parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }],
      terms: { payoutBindings: [{ payeeAddress: SELLER.address }], price: { amount: '1', currency: 'DEM' }, deadline } };
    const agreementHash = contentHash(agreement), record = { jobId, agreementHash }, logicalAddress = 'dacs3:commit:' + jobId;
    // The opening must precede the proposal. The settled Vet operation
    // continues to identify this order after its signed copy retires.
    saveBuyerAdmission(f.store(), orderOf(jobId), T0);
    const effect = await reserve(jobId, agreementHash);
    assert.equal(effect.state, 'new');
    if (f.complete) f.complete(effect, proposal);
    else completeWireEffect(f.journal, effect, proposal);
    const { db, transaction, retireSlots } = sellerStoreInternals(f.store());
    const admission = { ...admissionRecord(jobId), cleanup: { releasePending: false, holdCall: 'none', cause: null } };
    transaction(() => {
      db.prepare("INSERT INTO kit_context_admissions VALUES (?, ?, ?, 'settled', 1, ?)").run(jobId, buyer, T0, JSON.stringify(admission));
      f.store().boundCapacity.allocateWithin(admission);
      const path = paths.commitments;
      db.prepare("INSERT INTO kit_reservations VALUES (?, ?, ?, ?, ?, NULL, 'general', ?, ?, 'new', NULL, 2)")
        .run(sha256Hex(jobId), buyer, jobId, wireOperationId({ jobId, seller, path }), path, sha256Hex(jobId + path), T0);
    });
    const agreementAnchor = { nativeAddress: 'TEST-agreement', txRef: { kind: 'storage-program', address: 'TEST-agreement', writeTxHash: sha256Hex(agreementHash) } };
    const hash = sha256Hex(logicalAddress), receipt = { writer: seller, contentHash: contentHash(record), logicalAddress,
      nativeAddress: 'TEST-address', transactionRef: { value: hash }, blockRef: { height: '2' } };
    const commitment = { logicalAddress, committedAt: T0, record, agreementHash, anchorReceipt: receipt,
      anchorTxRef: { kind: 'storage-program', address: receipt.nativeAddress, writeTxHash: hash } };
    orders.set(jobId, { jobId, stage: 'committed', settlementBound: false, agreement, agreementHash, agreementAnchor,
      buyerBundle: { presentedBy: buyer }, commitment });
    answers.set(jobId, { state: 'completed', binding: wireOperationBinding({ profile, buyer, agreementHash }),
      outcome: { status: 200, text: JSON.stringify({ status: 'committed', address: logicalAddress }) } });
    const content = { from: SELLER.address, network: pins.network, chainIdentity: pins.chainIdentity, reference_block: 1,
      data: ['storageProgram', { data: record, metadata: { logicalAddress, artifactBinding: { writer: seller } } }] };
    const key = commitmentKey(content), input = { writer: seller, logicalAddress, artifact: record, artifactKind: 'FinalityCommitmentRecord' };
    const scope = digest({ jobId, seller, buyer, agreementHash, agreementAnchor, commitment, deadline, admittedAt: T0 });
    const closingBlock = { number: 200, hash: node.blockHash(200), account: 2, time: deadline, build: WINDOW_BUILD };
    // A complete proof names the blocks that were read for the payment and the two fork facts they were read under.
    const blocks = { scope: 'TEST-blocks', number: closingBlock.number, hash: closingBlock.hash, forks: { l2psSettlement: 0, referenceBlockRoom10: true } };
    const fields = { scope, closingBlock, blocks, head: node.head, first: 1, last: 2 };
    const proof = { ...fields, digest: digest(fields) };
    const row = { stage: 'verified', input, inputHash: digest(input), hash, receipt, signedProjection: { hash, content }, transaction: { content },
      unpaidClose: { ...proof } };
    rows.set(key, row);
    f.setTime(f.now() + 3_600_001);
    await watch.check({ key, row: structuredClone(row), artifacts, chain: node.proof, pins },
      { signal: t.signal, check() {}, read: work => work(), progress() {} });
    assert.equal(watch.ended(jobId), true);
    retireSlots(f.now(), jobId, { capacity: true, jobs: [] });
    assert.equal(db.prepare('SELECT proof FROM kit_unpaid_order_lines WHERE jobId = ?').pluck().get(jobId), proof.digest);
    assert.equal(f.store().jobSlotReleased(jobId), true);
    return agreementHash;
  }
  return { ...f, retire, reserve, node, orders, records: rows, restart() { f.reopen(); open(); },
    report: view => { payment = view; }, ended: job => watch.ended(job), sweep: () => sweepCommitments(artifacts, watch),
    next: () => reserve(JOB2, sha256Hex('next agreement')) };
}

for (const fixture of [accountingPort, accountingFixture]) test(`a completed proposal replay spends a nonce but leaves the one job slot free through expiry and restart (${fixture.name})`, async t => {
  const f = await shop(t, fixture), agreementHash = await f.retire(JOB);
  const dbOf = () => sellerStoreInternals(f.store()).db;
  const line = () => dbOf().prepare('SELECT * FROM kit_unpaid_order_lines').get();
  const original = line();
  const replay = await f.reserve(JOB, agreementHash);
  assert.equal(replay.state, 'completed');
  assert.deepEqual(replay.outcome, proposal);
  assert.equal(f.store().jobSlotReleased(JOB), true);
  assert.equal(f.store().boundCapacity.capacityReport().used, 1);
  assert.deepEqual(line(), original);
  for (const change of ["state = 'reserving'", "state = 'new'", "buyer = 'other'", "class = 'purchase'",
    "operationId = lower(hex(zeroblob(32)))", "key = (SELECT json_extract(requests, '$[0][0]') FROM kit_unpaid_order_lines)"]) {
    const { db } = sellerStoreInternals(f.store());
    db.exec('BEGIN');
    try {
      db.exec('UPDATE kit_reservations SET ' + change);
      assert.equal(f.ended(JOB), false, change);
    } finally { db.exec('ROLLBACK'); }
  }
  await f.sweep();
  assert.equal(f.ended(JOB), true);
  f.setTime(f.now() + 60_001);
  assert.equal(f.store().boundCapacity.capacityReport().used, 0);
  assert.equal(f.store().jobSlotReleased(JOB), true);
  f.restart();
  assert.equal(f.ended(JOB), false);
  await f.sweep();
  assert.equal(f.store().jobSlotReleased(JOB), true);
  assert.deepEqual(line(), original);
  assert.equal(dbOf().prepare('SELECT count(*) FROM kit_reservations').pluck().get(), 1);
  assert.equal((await f.next()).state, 'new');
});

test('a later payment needs its own delivered answer after a proposal replay', async t => {
  const f = await shop(t), agreementHash = await f.retire(JOB);
  assert.equal((await f.reserve(JOB, agreementHash)).state, 'completed');
  const { db } = sellerStoreInternals(f.store());
  db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(sha256Hex('payment'), JOB,
    wireOperationId({ jobId: JOB, seller, path: paths.payments }));
  f.report({ jobId: JOB, state: 'completed', delivered: false });
  await f.sweep();
  assert.equal(f.ended(JOB), false);
  await assert.rejects(f.next(), { code: 'peer_job_capacity' });
  f.report({ jobId: JOB, state: 'completed', delivered: true });
  assert.equal(f.ended(JOB), false);
  assert.equal((await f.next()).state, 'new');
});

test('a later turn cannot substitute another request, order or saved proof', async t => {
  const f = await shop(t), agreementHash = await f.retire(JOB);
  assert.equal((await f.reserve(JOB, agreementHash)).state, 'completed');
  const { db } = sellerStoreInternals(f.store());
  const requests = db.prepare('SELECT requests FROM kit_unpaid_order_lines').pluck().get();
  const order = f.orders.get(JOB), [record] = f.records.values(), { digest } = record.unpaidClose;
  for (const [change, restore] of [
    [() => db.exec("UPDATE kit_unpaid_order_lines SET requests = json_set(requests, '$[0][2]', lower(hex(zeroblob(32))))"),
      () => db.prepare('UPDATE kit_unpaid_order_lines SET requests = ?').run(requests)],
    [() => { order.settlementBound = true; }, () => { order.settlementBound = false; }],
    [() => { record.unpaidClose.digest = sha256Hex('another proof'); }, () => { record.unpaidClose.digest = digest; }],
  ]) {
    change();
    await f.sweep();
    assert.equal(f.ended(JOB), false);
    await assert.rejects(f.next(), { code: 'peer_job_capacity' });
    restore();
    assert.equal(f.ended(JOB), false);
    await f.sweep();
    assert.equal(f.ended(JOB), true);
  }
  assert.equal((await f.next()).state, 'new');
});

test('seventeen retired commitments share one place and keep their separate proofs across bounded turns', async t => {
  const f = await shop(t);
  const jobs = Array.from({ length: 17 }, (_, i) => JOB.slice(0, -2) + String(i).padStart(2, '0'));
  for (const job of jobs) await f.retire(job);
  const released = () => jobs.filter(job => f.store().jobSlotReleased(job));
  assert.deepEqual(released(), jobs);
  f.restart();
  assert.deepEqual(released(), []);
  const turn = async () => {
    f.node.reads.length = 0;
    await f.sweep();
    assert.equal(f.node.reads.filter(message => message === 'getBlockByNumber').length, 16);
  };
  await turn();
  assert.deepEqual(released(), jobs.slice(0, 16));
  await assert.rejects(f.next(), { code: 'peer_job_capacity' });
  await turn();
  assert.deepEqual(released(), jobs);
  // One order will not be visited. The fork change also invalidates its old proof.
  const { nonceEnforcement } = f.node.forks;
  f.node.forks.nonceEnforcement = { activated: true };
  await f.sweep();
  assert.deepEqual(released(), []);
  await assert.rejects(f.next(), { code: 'peer_job_capacity' });
  f.node.forks.nonceEnforcement = nonceEnforcement;
  await turn();
  assert.equal(released().length, 16);
  await turn();
  assert.deepEqual(released(), jobs);
  assert.equal((await f.next()).state, 'new');
});
