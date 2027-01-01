// Filing and shortening over the seller's two real journals, in either order and across a restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DACS_SELLER_HTTP_PATHS as paths, openWireRequestJournal, wireOperationId } from '@kynesyslabs/dacs/wire';
import { bindReconciledJournal } from '../src/dacs/unstarted-reservations.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { buyer } from './helpers/protocol-fixture.mjs';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { fileDeliveredOrders } from '../src/devnet-demo/journal-filing.mjs';
import { SELLER_ISSUANCE_JOURNALS } from '../src/devnet-demo/operator-approval.mjs';
import { saveObservedHistory } from '../src/devnet-demo/unpaid-dispatch-store.mjs';
import { finishedOrder, hash, lane, orderRecords, seller } from './helpers/filing-order.mjs';
import { checkFiledRows, orderRows } from './helpers/filed-order-rows.mjs';

const TABLES = `CREATE TABLE kit_slot_retirements(job, job_retired, context_retired); CREATE TABLE kit_terminal_closures(jobId, state);
  CREATE TABLE kit_job_owners(job, seller, closed, agreement_hash); CREATE TABLE kit_allocations(jobId, state, record);
  CREATE TABLE kit_payment_transactions(tx, jobId); CREATE TABLE peer_jobs(job); CREATE TABLE kit_unpaid_order_lines(jobId, proof);
  CREATE TABLE kit_job_holds(jobId, seller); CREATE TABLE kit_reservation_results(key, result);
  CREATE TABLE kit_reservations(jobId, state, key, rev, route, operationId, requestHash)`;

async function world(t, { maxRecords, reporter } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dacs-filing-')), f = finishedOrder(), records = orderRecords(f), db = new DatabaseSync(':memory:');
  const open = mode => SELLER_ISSUANCE_JOURNALS.slice(0, 2).map(name => openDurableWalletJournal({ path: join(directory, name), mode, maxRecords }));
  const w = { directory, f, records, db, jobs: [f.jobId], held: true, journals: open('create') };
  t.after(() => {
    for (const journal of w.journals) journal.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec(TABLES);
  const { row } = records, add = (table, ...values) => db.prepare(`INSERT INTO ${table} VALUES (${values.map(() => '?').join()})`).run(...values);
  add('kit_slot_retirements', f.jobId, 1, 1);
  add('kit_terminal_closures', f.jobId, 'finalised');
  add('kit_job_owners', f.jobId, seller, 1, row.agreement_hash);
  add('kit_allocations', f.jobId, 'released', row.record);
  add('kit_payment_transactions', row.tx, reporter ?? f.jobId);
  add('kit_job_holds', f.jobId, seller);
  add('kit_reservations', f.jobId, 'completed', 'ordinary', 1, paths.commitments, null, null);
  for (const { key, facts } of f.transport) await w.journals[0].put(key, facts);
  for (const { key, facts } of f.artifacts) await w.journals[1].put(key, facts);
  return Object.assign(w, {
    add,
    rows: () => orderRows(directory, w.jobs),
    restart() { for (const journal of w.journals) journal.close(); w.journals = open('open'); },
    file(unfiled = new Set(w.jobs)) {
      const [transportJournal, artifactJournal] = w.journals;
      fileDeliveredOrders({ ...records.source, db, held: () => w.held, transportJournal, artifactJournal, unfiled, filingApprovals: () => f.approvals });
    },
    // What the sweep of an ended unpaid order asks for these exact writes.
    shorten() {
      const [source, artifacts] = w.journals, [{ key }] = f.writes;
      return source.withWalletLock(lane, () => artifacts.withWalletLock(key, () => saveObservedHistory({ source, lane, artifacts, key, current: () => true }, () => f.writes)));
    },
  });
}
const historyRows = rows => rows.filter(row => row.history).length;

test('a shortened order stays shortened and charged when filing is asked, also after a restart', async t => {
  const w = await world(t);
  assert.equal(historyRows(w.rows()), 30);
  assert.equal(await w.shorten(), true);
  const saved = w.rows();
  assert.equal(historyRows(saved), 10);
  w.file();
  w.restart();
  w.file();
  assert.deepEqual(w.rows(), saved);
  assert.ok(saved.every(row => !row.archived));
});

test('a filed order is skipped by the shortening before and after a restart, and no filed row can be overwritten', async t => {
  const w = await world(t), saved = w.rows();
  assert.ok(saved.every(row => !row.archived));
  w.file();
  checkFiledRows(w.directory, w.jobs, saved);
  assert.equal(await w.shorten(), false);
  w.restart();
  assert.equal(await w.shorten(), false);
  w.file();
  checkFiledRows(w.directory, w.jobs, saved);
  for (const [journal, rows] of [[w.journals[0], w.f.transport], [w.journals[1], w.f.artifacts]]) {
    for (const { key, facts } of rows) {
      await assert.rejects(journal.put(key, { ...facts, changed: true }), { code: 'journal-key-exists' });
      await journal.put(key, facts);
    }
  }
  checkFiledRows(w.directory, w.jobs, saved);
});

test('a journal full of one filed order takes the writes of the next one', async t => {
  const w = await world(t, { maxRecords: 30 }), history = 'eb/next/' + hash + '/p1/signed';
  await assert.rejects(w.journals[0].put(history, { next: true }), { code: 'journal-capacity' });
  const saved = w.rows();
  w.file();
  await w.journals[0].put(history, { next: true });
  checkFiledRows(w.directory, w.jobs, saved);
});

for (const [name, change] of Object.entries({
  'an active reservation': w => w.add('kit_reservations', w.f.jobId, 'reserving', hash, 1, paths.commitmentSignature, null, null),
  'an unresolved approval': w => w.f.approvals.push({ ...w.f.approvals[0], signAuthorized: true, outcome: null }),
  'an unpaid proof': w => w.add('kit_unpaid_order_lines', w.f.jobId, hash),
  'a second reported payment': w => w.add('kit_payment_transactions', hash, w.f.jobId),
  'an open place': w => w.db.exec("UPDATE kit_allocations SET state = 'live'"),
  'an open order row': w => w.db.exec('UPDATE kit_job_owners SET closed = 0'),
  'a context place not yet returned': w => w.db.exec('UPDATE kit_slot_retirements SET context_retired = 0'),
  'a peer request that still names it': w => w.add('peer_jobs', w.f.jobId),
  'no reported payment': w => w.db.exec('DELETE FROM kit_payment_transactions'),
  'a missing delivery receipt': w => { delete w.records.session.deliveryReady; },
  'a lost seller lock': w => { w.held = false; },
})) test('an order with ' + name + ' is not filed', async t => {
  const w = await world(t), before = w.rows();
  change(w);
  w.file();
  assert.deepEqual(w.rows(), before);
});

test('a locked row in either journal stops the filing until it is free', async t => {
  const w = await world(t), before = w.rows();
  for (const [journal, { key }] of [[w.journals[0], w.f.transport[0]], [w.journals[1], w.f.artifacts[0]]]) {
    await journal.withWalletLock(key, async () => { w.file(); });
    assert.deepEqual(w.rows(), before);
  }
  w.file();
  checkFiledRows(w.directory, w.jobs, before);
});

function verifiedIntake(w) {
  const { session, row: { tx } } = w.records;
  session.buyerBundle = { presentedBy: buyer.claim };
  Object.assign(session.nativeEvidenceWork, { payerPayingKey: buyer.claim,
    intake: { disposition: 'verified', fulfilment: 'claim', settlementIdentity: { txHash: tx, includedAt: 100 } } });
}

function firstLateReport(w) {
  verifiedIntake(w);
  w.db.exec('DELETE FROM kit_payment_transactions');
  w.records.views[paths.payments] = { state: 'none', delivered: true };
  w.records.session.latePaymentReport = { jobId: w.f.jobId, txHash: w.records.row.tx, payerPayingKey: buyer.claim,
    nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE, includedBefore: 101 };
}

test('a first late report files the verified delivery without an ordinary reservation and makes room for another order', async t => {
  const w = await world(t, { maxRecords: 30 }), saved = w.rows();
  firstLateReport(w);
  w.restart();
  w.file();
  w.restart();
  checkFiledRows(w.directory, w.jobs, saved);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM kit_payment_transactions').get().n, 0);
  await w.journals[0].put('eb/next/' + hash + '/p1/signed', { next: true });
});

for (const [name, change] of Object.entries({
  'the saved report': s => { delete s.latePaymentReport; },
  'the same payment': s => { s.latePaymentReport.txHash = hash; },
  'the same payer': s => { s.latePaymentReport.payerPayingKey = seller; },
  'the same job': s => { s.latePaymentReport.jobId = '01JKZHGB5Z01FM7HGPW9C1ZJTM'; },
  'verified intake': s => { s.nativeEvidenceWork.intake.disposition = 'indeterminate'; },
  'timely inclusion': s => { s.latePaymentReport.includedBefore = 100; },
  'settlement credit': s => { s.settlementCredit = 'indeterminate'; },
  'delivery': s => { delete s.deliveryReady; },
  'delivery evidence': s => { delete s.deliveryEvidenceWork.receipt; },
  'the delivery view': (_, w) => { delete w.records.views[paths.payments].delivered; },
  'complete history': (_, w) => { w.f.approvals.length = 0; },
  'a paid closure': (_, w) => w.add('kit_unpaid_order_lines', w.f.jobId, hash),
})) test('a late report without ' + name + ' stays charged', async t => {
  const w = await world(t), before = w.rows();
  firstLateReport(w);
  change(w.records.session, w);
  w.file();
  assert.deepEqual(w.rows(), before);
});

test('with multiple wire reports only the claim matching the verified intake can account for delivery', async t => {
  const w = await world(t), before = w.rows();
  w.add('kit_payment_transactions', hash, w.f.jobId);
  verifiedIntake(w);
  w.records.session.nativeEvidenceWork.intake.settlementIdentity.txHash = hash;
  w.file();
  assert.deepEqual(w.rows(), before);
  w.records.session.nativeEvidenceWork.intake.settlementIdentity.txHash = w.records.row.tx;
  w.file();
  checkFiledRows(w.directory, w.jobs, before);
});

test('an unused optional commitment files only with the reconciled revision and a still absent operation', async t => {
  const w = await world(t), before = w.rows(), jobId = w.f.jobId, path = paths.commitmentSignature;
  w.db.exec(`CREATE TABLE kit_unpaid_totals(id, requests); CREATE TABLE kit_unpaid_keys(key, jobId);
    ALTER TABLE kit_unpaid_order_lines ADD COLUMN requests`);
  w.add('kit_reservations', jobId, 'reserving', hash, 2, path, wireOperationId({ jobId, seller, path }), 'a'.repeat(64));
  w.add('kit_reservation_results', hash, JSON.stringify({ kind: 'not-published' }));
  w.file();
  assert.deepEqual(w.rows(), before, 'a label without a reconciled journal is insufficient');
  bindReconciledJournal(w.db, openWireRequestJournal(mkdtempSync(join(w.directory, 'wire-'))));
  w.records.views[path] = { state: 'completed' };
  w.file();
  assert.deepEqual(w.rows(), before, 'the operation must still be absent');
  w.records.views[path] = { state: 'none' };
  w.db.exec("UPDATE kit_reservations SET rev = 3 WHERE state = 'reserving'");
  w.file();
  assert.deepEqual(w.rows(), before, 'a later revision cannot use the proof');
  w.db.exec("UPDATE kit_reservations SET rev = 2 WHERE state = 'reserving'");
  w.restart();
  w.file();
  w.restart();
  checkFiledRows(w.directory, w.jobs, before);
});

test('another reporter keeps the claim while only the verified settlement owner can file', async t => {
  const reporter = '01JKZHGB5Z01FM7HGPW9C1ZJTM', w = await world(t, { reporter });
  const { row: { tx }, session, source } = w.records, before = w.rows();
  const claim = () => w.db.prepare('SELECT * FROM kit_payment_transactions').all();
  const original = claim();
  assert.notEqual(w.f.jobId, reporter);
  verifiedIntake(w);
  const intake = session.nativeEvidenceWork.intake;
  intake.settlementId = 'demos:' + tx;
  for (const owner of [null, reporter, () => { throw new Error('unreadable'); }]) {
    source.agent.settlementJob = typeof owner === 'function' ? owner : () => owner;
    w.file();
    assert.deepEqual(w.rows(), before);
  }
  source.agent.settlementJob = id => id === 'demos:' + tx ? w.f.jobId : null;
  intake.disposition = 'indeterminate';
  w.file();
  assert.deepEqual(w.rows(), before);
  intake.disposition = 'verified';
  w.file();
  w.restart();
  checkFiledRows(w.directory, w.jobs, before);
  assert.deepEqual(claim(), original);
});
