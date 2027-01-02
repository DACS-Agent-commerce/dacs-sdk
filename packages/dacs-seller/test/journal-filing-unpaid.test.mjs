// Orders that ended unpaid leave the active budget of both journals, each only with the proof that ended it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } from '@kynesyslabs/dacs/substrate';
import { DACS_SELLER_HTTP_PATHS as paths, wireOperationId } from '@kynesyslabs/dacs/wire';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { completedGroups, fileDeliveredOrders } from '../src/devnet-demo/journal-filing.mjs';
import { SELLER_ISSUANCE_JOURNALS } from '../src/devnet-demo/operator-approval.mjs';
import { UNPAID_LINE_TABLE } from '../src/dacs/unpaid-order-line.mjs';
import { build, digest, finishedOrder, hash, seller } from './helpers/filing-order.mjs';
import { checkFiledRows, orderRows } from './helpers/filed-order-rows.mjs';

const vet = 'CompositeVerificationRecord', commitment = 'FinalityCommitmentRecord', scope = 'e'.repeat(64);

// Keeps the first `count` writes of a finished order: two Vets, then the commitment.
function unpaidOrder(count = 3, options = {}) {
  const f = finishedOrder(options), row = f.artifacts[2].facts;
  f.artifacts.splice(count);
  const kept = new Set(f.artifacts.map(({ facts }) => facts.hash)), keys = new Set(f.artifacts.map(({ key }) => key));
  const rows = f.transport.filter(({ history, facts }) => (history ? keys.has(facts.operationId) : kept.has(facts.hash)));
  f.transport.splice(0, Infinity, ...rows);
  f.approvals.splice(count);
  const closingBlock = { number: 60, hash, build, account: 4, time: 1 }, head = 60 + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
  const proof = { closingBlock, head, first: 2, last: 4 };
  if (count === 3) row.unpaidClose = { scope, ...proof, digest: digest({ scope, ...proof }) };
  const order = { kinds: count === 3 ? [vet, vet, commitment] : [vet, vet], unpaid: true, seller,
    proof: count === 3 ? row.unpaidClose.digest : null, expected: new Map(count === 3 ? [[commitment, row.hash]] : []) };
  const groups = (change = {}) => completedGroups(f.transport, f.artifacts, f.approvals, () => ({ ...order, kinds: [...order.kinds], ...change }));
  return { ...f, row, groups };
}
function allFiled(f, change) {
  const groups = f.groups(change);
  assert.equal(groups.length, 1);
  assert.deepEqual(new Set(groups[0].rows), new Set([...f.transport, ...f.artifacts]));
}

test('an unpaid order is filed whole with its included commitment and complete unpaid proof', () => allFiled(unpaidOrder()));

for (const [name, change] of Object.entries({
  'another saved proof': f => { f.row.unpaidClose.digest = hash; },
  'a proof with a lower head': f => { f.row.unpaidClose.head -= 1; },
  'a proof read on another build': f => { f.row.unpaidClose.closingBlock.build = 'unknown'; },
  'no proof': f => { delete f.row.unpaidClose; },
  'a commitment without its inclusion': f => { f.transport.at(-1).facts.stage = 'broadcast-started'; },
  'an unresolved approval': f => { Object.assign(f.approvals[2], { signAuthorized: true, outcome: null }); },
  'a missing Vet': f => { f.artifacts.shift(); },
})) test('an unpaid order with ' + name + ' stays charged', () => {
  const f = unpaidOrder();
  change(f);
  assert.deepEqual(f.groups(), []);
});

test('a shortened unpaid history is filed only with the outcome of these exact bytes', () => {
  const f = unpaidOrder();
  for (const { facts } of [...f.artifacts]) {
    const own = f.transport.filter(row => row.history && row.facts.operationId === f.artifacts.find(a => a.facts === facts).key);
    const [{ facts: signed }] = own, content = facts.signedProjection.content;
    f.transport.splice(f.transport.indexOf(own[1]), 5, { history: true, key: own[0].key.replace(/signed$/, 'observed'), facts: { ...signed, bytes: undefined, state: 'observed',
      audit: { hash: facts.hash, nonce: content.nonce, referenceBlock: 10, blockNumber: 40, outcome: 'included' } } });
  }
  allFiled(f);
  assert.deepEqual(f.groups({ unpaid: false }), [], 'a delivered order still needs its whole history');
  f.transport.find(row => row.facts.state === 'observed').facts.audit.blockNumber = 41;
  assert.deepEqual(f.groups(), []);
});

test('an order without a commitment is filed with one or two Vets, but no other approved write can disappear', () => {
  allFiled(unpaidOrder(2));
  const f = unpaidOrder(1);
  allFiled(f);
  f.approvals.push({ ...f.approvals[0], request: { content: { logicalAddress: 'other', nonce: 9 } } });
  assert.deepEqual(f.groups(), []);
});

test('an expired commitment is filed only with its own complete proof that it never runs', () => {
  const f = unpaidOrder(), { row } = f, source = f.transport.at(-1);
  const { hash: id, nonce, signedTransaction } = source.facts;
  const number = 10 + EXECUTION_WINDOW_BLOCKS, needed = number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS + 1;
  const close = { hash: id, nonce, sent: true, proven: true, closingBlock: { number, hash, build }, needed, head: needed };
  const expiredCommitment = { hash: id, signedTransaction }, expired = { proof: null, expected: new Map() };
  for (const key of ['receipt', 'signedProjection', 'unpaidClose', 'hash']) delete row[key];
  Object.assign(row, { stage: 'expired', commitmentClose: close, expiredCommitment });
  source.facts = { stage: 'failed', commitmentClose: close, expiredCommitment };
  allFiled(f, expired);
  assert.deepEqual(f.groups({ ...expired, unpaid: false }), []);
  for (const change of [{ head: needed - 1 }, { proven: false }, { nonce: nonce + 1 }, { hash }, { closingBlock: { ...close.closingBlock, build: 'unknown' } }]) {
    source.facts.commitmentClose = row.commitmentClose = { ...close, ...change };
    assert.deepEqual(f.groups(expired), []);
  }
});

test('a closing block saved on the clean rc.35 build files an unpaid and an expired order as one saved on rc.33 does', () => {
  const rc35 = '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks = ' [[true,0],[true,0]]';
  for (const [saved, filed] of [[build + forks, true], [rc35 + forks, true], ['1.0.0-rc.35' + forks, false], [rc35.slice(0, -1) + '0' + forks, false]]) {
    const unpaid = unpaidOrder(), { unpaidClose } = unpaid.row;
    unpaidClose.closingBlock.build = saved;
    const { closingBlock, head, first, last } = unpaidClose;
    unpaidClose.digest = digest({ scope, closingBlock, head, first, last });
    assert.equal(unpaid.groups({ proof: unpaidClose.digest }).length, filed ? 1 : 0, saved);

    const expired = unpaidOrder(), { row } = expired, source = expired.transport.at(-1), { hash: id, nonce, signedTransaction } = source.facts;
    const number = 10 + EXECUTION_WINDOW_BLOCKS, needed = number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS + 1;
    const close = { hash: id, nonce, sent: true, proven: true, closingBlock: { number, hash, build: saved }, needed, head: needed };
    const expiredCommitment = { hash: id, signedTransaction };
    for (const key of ['receipt', 'signedProjection', 'unpaidClose', 'hash']) delete row[key];
    Object.assign(row, { stage: 'expired', commitmentClose: close, expiredCommitment });
    source.facts = { stage: 'failed', commitmentClose: close, expiredCommitment };
    assert.equal(expired.groups({ proof: null, expected: new Map() }).length, filed ? 1 : 0, saved);
  }
});

// The store of a seller with this one retired order, and both journals with room for its rows only.
async function store(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dacs-unpaid-filing-')), f = unpaidOrder(), db = new DatabaseSync(':memory:');
  const open = mode => SELLER_ISSUANCE_JOURNALS.slice(0, 2).map(name => openDurableWalletJournal({ path: join(directory, name), mode, maxRecords: f.transport.filter(row => row.history).length }));
  const w = { directory, f, db, journals: open('create'), held: true, agent: { retainsPaymentWork: () => false, holdsRecordedPayment: () => false, retainsCommitmentWork: () => true } };
  t.after(() => { for (const journal of w.journals) journal.close(); db.close(); rmSync(directory, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE kit_purchase_profiles(job, profile); CREATE TABLE kit_slot_retirements(job, job_retired, context_retired); CREATE TABLE kit_terminal_closures(jobId, state);
    CREATE TABLE kit_job_owners(job, seller, closed, agreement_hash); CREATE TABLE kit_allocations(jobId, state, record); CREATE TABLE peer_jobs(job);
    CREATE TABLE kit_payment_transactions(tx, jobId, operationId); CREATE TABLE kit_late_payment_reports(jobId, tx, binding, reason); CREATE TABLE kit_job_holds(jobId, seller); CREATE TABLE kit_reservations(jobId, state, route, operationId)`);
  for (const statement of [UNPAID_LINE_TABLE].flat()) db.exec(statement);
  const add = (table, ...values) => db.prepare(`INSERT INTO ${table} VALUES (${values.map(() => '?').join()})`).run(...values);
  const agreementHash = 'd'.repeat(64), slots = [paths.context, paths.proposals, paths.commitments, paths.payments].map(route => [route, 'returned']);
  add('kit_slot_retirements', f.jobId, 1, 1);
  add('kit_terminal_closures', f.jobId, 'aborted-by-self');
  add('kit_job_owners', f.jobId, seller, 1, agreementHash);
  add('kit_allocations', f.jobId, 'released', JSON.stringify({ jobId: f.jobId, seller, slots: Object.fromEntries(slots) }));
  add('kit_unpaid_order_lines', f.jobId, f.row.unpaidClose.digest,
    JSON.stringify([[scope, wireOperationId({ jobId: f.jobId, seller, path: paths.commitments }), scope, 'completed']]));
  w.session = { twoSidedProfile: true, jobId: f.jobId, agreementHash, stage: 'committed', settlementBound: false, commitment: { anchorReceipt: { transactionRef: { value: f.row.hash } } } };
  w.views = { [paths.commitments]: { state: 'completed', outcome: { status: 200 } }, [paths.commitmentSignature]: { state: 'none' }, [paths.payments]: { state: 'none' } };
  for (const { key, facts } of f.transport) await w.journals[0].put(key, facts);
  for (const { key, facts } of f.artifacts) await w.journals[1].put(key, facts);
  return Object.assign(w, { rows: () => orderRows(directory, [f.jobId]), restart() { for (const journal of w.journals) journal.close(); w.journals = open('open'); },
    file: () => fileDeliveredOrders({ db, seller, held: () => w.held, artifactKinds: [vet, commitment, 'Deliverable', 'SettlementEvidence'],
      agent: { ...w.agent, durableSessionOf: job => (job === f.jobId ? w.session : undefined) }, wireOperationView: ({ path }) => w.views[path],
      commitmentEnded: () => false, transportJournal: w.journals[0], artifactJournal: w.journals[1], unfiled: new Set([f.jobId]), filingApprovals: () => f.approvals }) });
}

test('a journal full of one unpaid order takes the writes of the next one, and every row stays readable after a restart', async t => {
  const w = await store(t), history = 'eb/next/' + hash + '/p1/signed', before = w.rows();
  await assert.rejects(w.journals[0].put(history, { next: true }), { code: 'journal-capacity' });
  w.file();
  await w.journals[0].put(history, { next: true });
  checkFiledRows(w.directory, [w.f.jobId], before);
  w.restart();
  w.file();
  checkFiledRows(w.directory, [w.f.jobId], before);
});

for (const [name, change] of Object.entries({
  'a payment this seller holds': w => { w.agent.holdsRecordedPayment = () => true; },
  'payment work still open': w => { w.agent.retainsPaymentWork = () => true; },
  'a reported payment without a saved refusal': w => { w.db.exec("INSERT INTO kit_payment_transactions VALUES ('" + hash + "', '" + w.f.jobId + "', '" + hash + "')"); },
  'a payment answer': w => { w.views[paths.payments] = { state: 'completed', outcome: { status: 200 } }; },
  'a line for another proof': w => { w.db.exec("UPDATE kit_unpaid_order_lines SET proof = '" + hash + "'"); },
  'an open place': w => { w.db.exec("UPDATE kit_allocations SET state = 'live'"); },
  'an open order': w => { w.db.exec('UPDATE kit_job_owners SET closed = 0'); },
  'a lost seller lock': w => { w.held = false; },
})) test('an unpaid order with ' + name + ' is not filed', async t => {
  const w = await store(t), before = w.rows();
  change(w);
  w.file();
  assert.deepEqual(w.rows(), before);
});

test('an ordinary order that ended unpaid stays charged, and the same order with a two-sided profile is filed', async t => {
  const w = await store(t), before = w.rows(), history = 'eb/next/' + hash + '/p1/signed';
  delete w.session.twoSidedProfile;
  for (const profile of [null, '{"id":"TEST"}']) {
    if (profile) w.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?)').run(w.f.jobId, profile);
    w.file();
    assert.deepEqual(w.rows(), before);
    await assert.rejects(w.journals[0].put(history, { next: true }), { code: 'journal-capacity' });
  }
  w.db.prepare('UPDATE kit_purchase_profiles SET profile = ?').run('{"id":"TEST","modules":{}}');
  w.file();
  await w.journals[0].put(history, { next: true });
});
