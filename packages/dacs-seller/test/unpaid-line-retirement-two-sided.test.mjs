// SQLite retirement with the wire, session and proof readers fixed at the purchase boundary.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, isTp1WireProfile, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { closeUnpaidOrderWithin, lineCompleted, lineKeeps, lineRequests, retiredRequests } from '../src/dacs/unpaid-order-line.mjs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

const { checkSellerStart } = await loadRecoveryStart();
const { createContextAdmissionTransaction } = await import('../src/dacs/seller-admission-transaction.mjs');
const { createPurchaseCapacity } = await import('../src/dacs/seller-purchase-capacity.mjs');
const { createSellerTransportStore, sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');

const jobId = '01M5YKPJG0248H248H248H248H', otherJob = '01M5YKPJG048H248H248H248H2', seller = 'TEST-seller', buyer = 'TEST-buyer';
const listingPin = { listingId: 'TEST-listing', version: 1, contentHash: sha256Hex('listing') };
const routes = [paths.context, paths.proposals, paths.commitments];
const now = () => 10_000_000;
// Whether the place is back, the job rows, the accounting rows, the lines and the indexed requests.
const HELD = [false, 1, 3, 0, 0], RETURNED = [true, 0, 0, 1, 3];
const answered = ({ path }) => routes.includes(path) ? { state: 'completed', closed: path === paths.commitments } : { state: 'none' };
const keyOf = (job, path) => sha256Hex(job === jobId ? path : job + path);

function fixture(t, inspect, { jobs = [jobId], dir = mkdtempSync(join(tmpdir(), 'TEST-retirement-')), seed = true, units, purchase, ...options } = {}) {
  const { seller, buyer, agreementHash } = purchase ?? { seller: 'TEST-seller', buyer: 'TEST-buyer', agreementHash: sha256Hex('agreement') };
  if (seed) mkdirSync(join(dir, 'transport'), { mode: 0o700 });
  const store = createSellerTransportStore({
    path: join(dir, 'transport', 'transport.sqlite'), now, contextSessionState: () => 'aborted-by-self',
    wireOperationView: inspect ?? answered,
    keepsPurchase: () => true, retainsCommitmentWork: () => false, holdsPayment: () => false, retainsOrder: () => true, ...options,
  });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { db, sessionState, transaction, keepPurchaseProfileWithin, retireSlots, closeUnpaidOrder } = sellerStoreInternals(store);
  const capacity = createPurchaseCapacity({ store, sessionState, now, ...(units === undefined ? {} : { maxRecords: units }) });
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const pin = JSON.stringify(listingPin);
  if (seed) for (const job of jobs) transaction(() => {
    run('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)', job, buyer, seller, pin);
    run('INSERT INTO kit_job_owners VALUES (?, ?, ?, ?, ?, 0)', job, buyer, seller, pin, agreementHash);
    run('INSERT INTO peer_jobs VALUES (?, ?)', job, JSON.stringify({ jobId: job, buyer, seller, listingPin, agreementHash }));
    keepPurchaseProfileWithin(job, RECOVERY_PROFILE, 1);
    run("INSERT INTO kit_context_admissions VALUES (?, ?, 1, 'settled', 4, ?)", job, buyer,
      JSON.stringify({ jobId: job, seller, buyer, listingPin, cleanup: { releasePending: false, holdCall: 'none', cause: null } }));
    capacity.allocateWithin({ jobId: job, buyer, seller, listingPin });
    for (const path of routes) {
      run("INSERT INTO kit_reservations VALUES (?, ?, ?, ?, ?, NULL, 'general', ?, 1, 'new', NULL, 1)",
        keyOf(job, path), buyer, job, wireOperationId({ jobId: job, seller, path }), path, sha256Hex('request ' + path));
      run("INSERT INTO kit_reservation_results VALUES (?, '{}')", keyOf(job, path));
    }
  });
  const retire = () => retireSlots(now(), jobId, { capacity: true, jobs: [] });
  const prove = proven => closeUnpaidOrder(id => id === jobId ? { jobId, seller, proof: sha256Hex('proof'), proven } : undefined);
  const count = table => db.prepare(`SELECT count(*) n FROM ${table}`).get().n;
  const state = () => [store.jobSlotReleased(jobId), count('peer_jobs'), count('kit_reservations'), count('kit_unpaid_order_lines'), lineRequests(db).length];
  // Every row of every table: accounting, index, counters, place, owner, units and closure.
  const everything = () => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
  return { db, dir, retire, prove, state, capacity, store, everything };
}
// The records of orders that a reader names and whose session is known to have ended, with their units still live: what a check that does
// not pass must leave as it is.
function endedRecords({ store, capacity, everything }, jobs = [jobId]) {
  sellerStoreInternals(store).closeUnpaidOrder(id => ({ jobId: id, seller, proof: sha256Hex('proof'), proven: () => false }));
  for (const job of jobs) assert.equal(store.sessionTerminal(job), true);
  assert.deepEqual(capacity.capacityReport().allocations.map(({ state }) => state), jobs.map(() => 'live'));
  return everything();
}

// The saves of an order's transaction. As a child of the stop case this file ends its process directly after one of them.
const SAVES = {
  'its place is marked': 'INSERT ON main.kit_slot_retirements',
  'its owner row is closed': 'UPDATE ON main.kit_job_owners',
  'its retirement names the owner': 'UPDATE ON main.kit_slot_retirements',
  'its job row is gone': 'DELETE ON main.peer_jobs',
  'its units are released': 'UPDATE ON main.kit_allocations',
  'its line is written': 'INSERT ON main.kit_unpaid_order_lines',
  'its index is written': 'INSERT ON main.kit_unpaid_keys',
  'its count is written': 'INSERT ON main.kit_unpaid_totals',
  'its results are gone': 'DELETE ON main.kit_reservation_results',
  'its last row is gone, before the commit': 'DELETE ON main.kit_reservations WHEN NOT EXISTS (SELECT 1 FROM kit_reservations)',
};
if (process.argv[2] === 'stop') {
  const [dir, point] = process.argv.slice(3), { db, prove, retire } = fixture({ after() {} }, undefined, { dir, seed: false });
  const stop = () => { process.kill(process.pid, 'SIGKILL'); return null; };
  db.function('test_stop', stop);
  if (point in SAVES) db.exec(`CREATE TEMP TRIGGER stop_here AFTER ${SAVES[point]} BEGIN SELECT test_stop(); END`);
  prove(() => true);
  retire();
  if (point === 'committed') stop();
  process.exit(3);
}

const changes = {
  'a delegated payment command': db => {
    db.exec('CREATE TABLE delegated_command_requests (jobId TEXT, route TEXT)');
    return db.prepare('INSERT INTO delegated_command_requests VALUES (?, ?)').run(jobId, paths.payments);
  },
  'no purchase profile': db => db.prepare('DELETE FROM kit_purchase_profiles WHERE job = ?').run(jobId),
  'no terminal closure': db => db.prepare('DELETE FROM kit_terminal_closures WHERE jobId = ?').run(jobId),
  'a counting request': db => db.prepare('UPDATE kit_reservations SET at = ? WHERE route = ?').run(now(), paths.context),
};

const unreadable = () => { throw new Error('TEST record unavailable'); };

test('restart refuses an empty profile and a retired revision even when listed', t => {
  const { db, dir } = fixture(t);
  const check = () => checkSellerStart(dir, [RECOVERY_PROFILE.revision, 'TP-1'], { now });
  check();
  const retired = { ...RECOVERY_PROFILE, revision: 'TP-1' };
  assert.equal(isTp1WireProfile(retired), true);
  const save = db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?');
  for (const profile of [{}, retired]) {
    assert.equal(save.run(canonicalize(profile), jobId).changes, 1);
    assert.throws(check, { code: 'previous_purchase_open' });
    save.run(canonicalize(RECOVERY_PROFILE), jobId);
    check();
  }
});

test('a process that stops at a save before the commit leaves the order held, and after the commit its place is returned once', { concurrency: 4 }, async t => {
  await Promise.all([...Object.keys(SAVES), 'committed'].map(point => t.test(point, async t => {
    const first = fixture(t), before = endedRecords(first);
    first.store.close();
    const ended = await new Promise(resolve => execFile(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), 'stop', first.dir, point],
      error => resolve(error?.signal ?? error)));
    assert.equal(ended, 'SIGKILL');
    const { db, store, state, prove, retire, everything } = fixture(t, undefined, { dir: first.dir, seed: false });
    let checked = 0;
    if (point !== 'committed') assert.deepEqual(everything(), before);
    else {
      // A reopened store holds the slot until the reader verifies the original proof and requests.
      assert.equal(store.jobSlotReleased(jobId), false);
      const proof = sha256Hex('proof');
      const expected = before.kit_reservations.map(({ key, operationId, requestHash, state, route }) => ({ key, operationId, requestHash, state, route }))
        .sort((a, b) => a.key < b.key ? -1 : 1);
      sellerStoreInternals(store).closeUnpaidOrder(id => id === jobId && isDeepStrictEqual(retiredRequests(db, id, seller, proof, answered), expected)
        ? { jobId, seller, proof, proven: () => { checked++; return false; } } : undefined);
    }
    assert.deepEqual(state(), point === 'committed' ? RETURNED : HELD);
    const committed = point === 'committed' ? everything() : null;
    if (!committed) prove(() => { checked++; return true; });
    retire();
    assert.deepEqual(state(), RETURNED);
    assert.equal(checked, point === 'committed' ? 0 : 1);
    if (committed) assert.deepEqual(everything(), committed);
  })));
});

test('the watcher rechecks the exact saved proof and order in the retirement transaction', async t => {
  const { scriptedChain, WINDOW_BUILD } = await import('./helpers/asked-line-world.mjs');
  const { buyer: payer, seller: shop } = await import('./helpers/protocol-fixture.mjs');
  const { commitmentKey } = await import('../src/devnet-demo/commitment-window.mjs');
  const { watchUnpaidCommitments } = await import('../src/devnet-demo/unpaid-commitment.mjs');
  const buyer = payer.claim, seller = shop.claim, profile = RECOVERY_PROFILE, deadline = 100_000;
  const agreement = { jobId, parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }],
    terms: { payoutBindings: [{ payeeAddress: shop.address }], price: { amount: '1', currency: 'DEM' }, deadline } };
  const agreementHash = contentHash(agreement), record = { jobId, agreementHash }, logicalAddress = 'TEST-commitment';
  const agreementAnchor = { nativeAddress: 'TEST-agreement', txRef: { kind: 'storage-program', address: 'TEST-agreement', writeTxHash: sha256Hex('agreement') } };
  const hash = sha256Hex('commitment'), receipt = { writer: seller, contentHash: contentHash(record), logicalAddress,
    nativeAddress: 'TEST-address', transactionRef: { value: hash }, blockRef: { height: '2' } };
  const commitment = { logicalAddress, committedAt: 1, record, agreementHash, anchorReceipt: receipt,
    anchorTxRef: { kind: 'storage-program', address: receipt.nativeAddress, writeTxHash: hash } };
  const agent = {
    durableSessionOf: () => ({ jobId, stage: 'committed', settlementBound: false, agreement, agreementHash, agreementAnchor,
      buyerBundle: { presentedBy: buyer }, commitment }),
    retainsPaymentWork: () => false, holdsRecordedPayment: () => false,
  };
  const binding = wireOperationBinding({ profile, buyer, agreementHash });
  const answer = { state: 'completed', binding, outcome: { status: 200, text: JSON.stringify({ status: 'committed', address: logicalAddress }) } };
  const inspectOperation = ({ path }) => routes.includes(path) ? answer : { state: 'none' };
  let watch;
  const view = target => ({ ...inspectOperation(target), closed: target.path === paths.commitments && watch?.ended(target.jobId) === true });
  const { db, store, retire, state, everything } = fixture(t, view, { purchase: { buyer, seller, agreementHash } });
  const admissionRecord = () => ({ jobId, seller, buyer, state: 'settled', admittedAt: 1, contextOutcome: 'success' });
  const open = () => watchUnpaidCommitments({ agent, db, admissionRecord, inspectOperation, profile, seller, now, held: () => true });
  const node = scriptedChain({ number: 2, head: 200 });
  node.answer = (message, data) => {
    assert.equal(db.inTransaction, false);
    if (message === 'getBlockByNumber') return { number: data.blockNumber, status: 'confirmed', hash: node.blockHash(data.blockNumber),
      content: { timestamp: 100, ordered_transactions: [] } };
  };
  const pins = { endpoint: 'https://node.invalid', network: 'testnet', chainIdentity: node.identity };
  const content = { from: shop.address, network: pins.network, chainIdentity: pins.chainIdentity, reference_block: 1,
    data: ['storageProgram', { data: record, metadata: { logicalAddress, artifactBinding: { writer: seller } } }] };
  const key = commitmentKey(content), input = { writer: seller, logicalAddress, artifact: record, artifactKind: 'FinalityCommitmentRecord' };
  const digest = value => sha256Hex(canonicalize(value));
  const scope = digest({ jobId, seller, buyer, agreementHash, agreementAnchor, commitment, deadline, admittedAt: 1 });
  const old = { scope, closingBlock: { number: 180, hash: node.blockHash(180), account: 2, time: deadline }, progress: { through: 1 } };
  let row = { stage: 'verified', input, inputHash: digest(input), hash, receipt, signedProjection: { hash, content }, transaction: { content }, unpaidClose: old };
  const attempts = [];
  let tail = Promise.resolve(), writes = 0, stop = true;
  const artifacts = {
    get: async () => structuredClone(row),
    withWalletLock: (_, work) => {
      const result = tail.then(work);
      attempts.push(result);
      tail = result.catch(() => {});
      return result;
    },
    put: async (_, value) => {
      if (stop) throw new Error('TEST stop before save');
      writes++;
      row = structuredClone(value);
    },
    usage: describe => ({ rows: [{ key, facts: describe(key, structuredClone(row)) }] }),
  };
  const turn = { signal: t.signal, check() {}, read: work => work(), progress() {} };
  const check = () => watch.check({ key, row: structuredClone(row), artifacts, chain: node.proof, pins }, turn);
  retire();
  assert.deepEqual(state(), HELD);
  watch = open();
  // The reader holds on a failed write. Check the error at the lock boundary.
  await check();
  await assert.rejects(attempts.shift(), /TEST stop before save/);
  assert.equal(watch.ended(jobId), false);
  assert.deepEqual(row.unpaidClose, old);
  watch = open();
  stop = false;
  node.number = 1;
  await check();
  assert.deepEqual(row.unpaidClose, old);
  node.number = 2;
  assert.equal(attempts.length, 0);
  await Promise.all([check(), check()]);
  const results = await Promise.allSettled(attempts);
  assert.equal(results.length, 2);
  assert.equal(writes, 1);
  assert.equal(results.filter(result => result.reason?.message === 'order changed').length, 1);
  const closingBlock = { number: 200, hash: node.blockHash(200), account: 2, time: deadline, build: WINDOW_BUILD };
  assert.deepEqual(row.unpaidClose, { scope, closingBlock });
  node.head += 16;
  const proof = { scope, closingBlock, head: node.head, first: 1, last: 2 };
  row.unpaidClose = { ...proof, digest: digest(proof) };
  await check();
  assert.equal(watch.ended(jobId), true);
  assert.equal(watch.ended(otherJob), false);
  assert.equal(watch.lineFor(jobId).proven(), false);
  retire();
  assert.deepEqual(state(), HELD);
  sellerStoreInternals(store).closeUnpaidOrder(watch.lineFor);
  const before = everything(), saved = structuredClone(row), reads = node.reads.length;
  for (const change of [
    () => { row.unpaidClose.digest = sha256Hex('other'); },
    () => { row.unpaidClose.closingBlock.build = 'other'; },
    () => { row.unpaidClose.scope = sha256Hex('other'); },
    () => { row = undefined; },
  ]) {
    change();
    retire();
    assert.deepEqual(everything(), before);
    row = structuredClone(saved);
  }
  db.exec("CREATE TEMP TRIGGER change_order AFTER UPDATE ON kit_allocations BEGIN UPDATE kit_reservations SET rev = rev + 1; END");
  retire();
  assert.deepEqual(everything(), before);
  db.exec('DROP TRIGGER change_order');
  retire();
  assert.deepEqual(state(), RETURNED);
  assert.equal(db.prepare('SELECT proof FROM kit_unpaid_order_lines').pluck().get(), digest(proof));
  assert.equal(node.reads.length, reads);
  assert.equal(watch.ended(jobId), true);
  for (const sql of [
    "UPDATE kit_purchase_profiles SET profile = '{}'",
    "UPDATE kit_unpaid_order_lines SET proof = lower(hex(zeroblob(32)))",
    "UPDATE kit_unpaid_order_lines SET requests = json_set(requests, '$[0][2]', lower(hex(zeroblob(32))))",
    'DELETE FROM kit_unpaid_keys',
    'DELETE FROM kit_terminal_closures',
    'UPDATE kit_job_owners SET closed = 0',
    'UPDATE kit_slot_retirements SET context_retired = 0',
  ]) {
    db.exec('BEGIN');
    try {
      assert.ok(db.prepare(sql).run().changes > 0, sql);
      assert.equal(watch.ended(jobId), false, sql);
      assert.equal(store.jobSlotReleased(jobId), false, sql);
    } finally { db.exec('ROLLBACK'); }
    assert.equal(watch.ended(jobId), true, sql);
    assert.equal(store.jobSlotReleased(jobId), true, sql);
  }
  agent.holdsRecordedPayment = () => true;
  assert.equal(watch.ended(jobId), false);
  assert.equal(store.jobSlotReleased(jobId), false);
  agent.holdsRecordedPayment = () => false;
  assert.equal(store.jobSlotReleased(jobId), true);
  watch.begin();
  assert.equal(store.jobSlotReleased(jobId), false);
  await check();
  assert.equal(watch.ended(jobId), true);
  sellerStoreInternals(store).transaction(() => assert.equal(watch.lineFor(jobId).proven(), false));
  assert.deepEqual(state(), RETURNED);
  assert.equal(writes, 1);
});
