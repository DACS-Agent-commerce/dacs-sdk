// Which orders the seller files, over signed journal rows in memory. journal-filing-store.test.mjs runs the same rows in real journals.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { SELLER_ISSUANCE_JOURNALS } from '../src/devnet-demo/operator-approval.mjs';
import { EXECUTION_WINDOW_BLOCKS } from '@kynesyslabs/dacs/substrate';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { commitMembership, completedGroups, deliveredOrder } from '../src/devnet-demo/journal-filing.mjs';
import { journalRowFacts, walletJournalReport } from '../src/devnet-demo/wallet-journal-room.mjs';
import { isFiledRow } from '../src/devnet-demo/unpaid-dispatch-store.mjs';
import { build, digest, finishedOrder, hash, kinds, orderRecords } from './helpers/filing-order.mjs';

const allRows = f => [...f.transport, ...f.artifacts];
function allFiled(f) {
  const groups = f.groups();
  assert.equal(groups.length, 1);
  assert.deepEqual(new Set(groups[0].rows), new Set(allRows(f)));
}
const room = ({ transport, artifacts }, archived) => {
  const store = rows => ({ maxRecords: 90, maxValueBytes: 50_000, maxTotalBytes: 10_000_000,
    rows: rows.map(({ key, facts, history }) => ({ key, history, facts: journalRowFacts(key, facts), bytes: 1000, archived })) });
  return walletJournalReport({ transport: store(transport), artifacts: store(artifacts), artifactKinds: kinds, freeDisk: 1e10, openOrders: [] });
};
// The first signed record and one observed record per write, as saveObservedHistory leaves them.
function shorten(f) {
  const kept = f.transport.filter(({ history, facts }) => !history || facts.passId === 'p1' && facts.state === 'signed');
  f.transport.splice(0, Infinity, ...kept.flatMap(row => row.history ? [row, { ...row, key: row.key.replace(/signed$/, 'observed'),
    facts: { ...row.facts, bytes: undefined, state: 'observed', audit: { outcome: 'included' } } }] : [row]));
}

for (const predecessors of [0, 2]) {
  test(`a delivered order with ${predecessors} replaced CREATEs is filed with every row, and its room is free again`, () => {
    const f = finishedOrder({ predecessors }), before = structuredClone(allRows(f));
    allFiled(f);
    assert.equal(room(f, false).ordersFit, 0);
    assert.equal(room(f, true).ordersFit, 1);
    assert.ok(room(f, true).stores.every(store => !store.rowsUsed && !store.bytesUsed));
    assert.deepEqual(allRows(f), before);
  });
}

test('a shortened order is never filed, stays as it is and counts its remaining rows once', () => {
  const f = finishedOrder();
  allFiled(f);
  shorten(f);
  const before = structuredClone(allRows(f));
  assert.deepEqual(f.groups(), []);
  assert.deepEqual(allRows(f), before);
  assert.deepEqual(room(f, undefined).stores.map(store => store.rowsUsed), [10, 5, 5]);
});

test('filing names each row of its own order only, and an incomplete order beside it stays counted', () => {
  const a = finishedOrder(), b = finishedOrder({ jobId: '01JKZHGB5Z01FM7HGPW9C1ZJTM', firstNonce: 6 });
  const orders = { [a.jobId]: a, [b.jobId]: b };
  const groups = () => completedGroups([...a.transport, ...b.transport], [...a.artifacts, ...b.artifacts], [...a.approvals, ...b.approvals], job => orders[job].order());
  assert.deepEqual(groups().map(({ jobId, rows }) => [jobId, new Set(rows)]), [a, b].map(f => [f.jobId, new Set(allRows(f))]));
  b.transport.splice(5, 1);
  assert.deepEqual(groups().map(({ jobId }) => jobId), [a.jobId]);
});

for (const [name, change] of Object.entries({
  'missing original transfer': f => f.transport.splice(f.transport.findIndex(row => row.facts === f.previous[0]), 1),
  'missing earlier link': f => f.artifacts[3].facts.supersedes.earlier.pop(),
  'earlier write on unknown build': f => { f.previous[0].closing.build = 'unlisted'; },
  'later confirmed height': f => { f.previous[1].storageWriteReferenceBlock++; },
  'used number alone': f => { delete f.previous[0].closing; },
  'mismatched hash': f => { f.previous[0].hash = hash; },
  'open approval': f => f.approvals.push({ ...f.approvals[0], signAuthorized: true, outcome: null }),
  'approval still being asked': f => f.approvals.push({ jobId: f.jobId, openAttempt: true }),
  'held place for a Vet': f => f.approvals.push({ jobId: f.jobId, contextHold: 'hold', released: false }),
  'policy reservation without an outcome': f => f.approvals.push({ ...f.approvals[0], policy: true, reservationId: 'one', outcome: null }),
  'unanswered confirmation': f => f.transport.splice(2, 1),
  'unanswered send': f => f.transport.splice(5, 1),
  'unproven current write': f => { f.transport.at(-1).facts.stage = 'broadcast-started'; },
  'missing commitment': f => f.artifacts.splice(2, 1),
  'unverified delivery': f => { f.artifacts[3].facts.stage = 'issued'; },
  'proven unpaid commitment': f => { f.artifacts[2].facts.unpaidClose = { digest: hash }; },
  'another sent write of the order': f => f.transport.push(finishedOrder({ firstNonce: 20 }).transport[6]),
  'another signed write of the order': f => f.transport.push(...finishedOrder({ firstNonce: 20 }).transport.slice(0, 6)),
  'a signed write of the order under an operation no row names': f => f.transport.push(...finishedOrder({ firstNonce: 20 }).transport.slice(0, 6)
    .map(row => ({ ...row, facts: { ...row.facts, operationId: 'demo/replacement/' + 'e'.repeat(64) } }))),
})) test('an order stays counted with ' + name, () => {
  const f = finishedOrder({ predecessors: 2 });
  allFiled(f);
  change(f);
  assert.deepEqual(f.groups(), []);
});

for (const lost of ['unknown', 'interrupted']) {
  test('an ' + lost + ' dispatch answer needs final inclusion of the signed hash', () => {
    const f = finishedOrder({ predecessors: 1 }), intent = f.transport[6].facts, answer = f.transport[5];
    if (lost === 'unknown') {
      answer.facts.state = 'dispatch-unknown';
      answer.key = answer.key.replace('acknowledged', 'unknown');
    } else f.transport.splice(5, 1);
    assert.deepEqual(f.groups(), []);
    intent.receipt.blockHash = hash;
    allFiled(f);
    intent.receipt.hash = hash;
    assert.deepEqual(f.groups(), []);
    intent.receipt.hash = intent.hash;
    intent.stage = 'broadcast-started';
    assert.deepEqual(f.groups(), []);
  });
}

test('recovery intent is filed only with the same proven projection', () => {
  const f = finishedOrder({ predecessors: 1 }), intent = f.previous[0];
  const facts = { stage: 'intent', projectionHash: digest(intent.signedTransaction) };
  f.artifacts.push({ key: 'demo/recovery/' + intent.hash, facts });
  allFiled(f);
  facts.projectionHash = hash;
  assert.deepEqual(f.groups(), []);
  facts.projectionHash = digest(intent.signedTransaction);
  delete intent.closing;
  assert.deepEqual(f.groups(), []);
});

test('a replaced CREATE that was never sent needs its own released approval, matching bytes and full closing block', () => {
  const f = finishedOrder({ predecessors: 1, ledgerKind: 'Deliverable' }), old = f.previous[0];
  const line = f.approvals[3], prior = f.artifacts[3].facts.supersedes;
  f.transport.splice(f.transport.findIndex(row => row.facts === old), 1);
  delete prior.earlier;
  Object.assign(prior, { approvalHash: line.approvalHash, transaction: { content: old.signedTransaction.content } });
  allFiled(f);
  for (const change of [{ approvalHash: hash }, { referenceBlock: 11 }, { neverRuns: false }, { outcome: 'spent' },
    { closingBlock: { ...line.closingBlock, number: 9 + EXECUTION_WINDOW_BLOCKS } },
    { closingBlock: { ...line.closingBlock, build: 'unknown' } }]) {
    f.approvals[3] = { ...line, ...change };
    assert.deepEqual(f.groups(), []);
  }
  f.approvals[3] = line;
  assert.equal(build, line.closingBlock.build);
  line.request.content.exactCreate = '{}';
  assert.deepEqual(f.groups(), []);
});

test('only a fully delivered order with every place returned is taken for filing', () => {
  const f = finishedOrder(), read = change => {
    const records = orderRecords(f);
    change?.(records);
    return deliveredOrder(records.source, records.row);
  };
  const { kinds: found, expected } = read();
  assert.deepEqual([found, expected], [f.order().kinds, new Map([...f.expected].filter(([kind]) => kind !== kinds[0]))]);
  // A verified delivery without a stored payment answer counts as well.
  assert.ok(read(({ views }) => { views[paths.payments] = { state: 'none', delivered: true }; }));
  for (const [name, change] of Object.entries({
    'payment in progress': ({ views }) => { views[paths.payments] = { state: 'pending' }; },
    'no payment answer': ({ views }) => { views[paths.payments] = { state: 'none' }; },
    'refused commitment': ({ views }) => { views[paths.commitments].outcome.status = 409; },
    'ended commitment': ({ views }) => { views[paths.commitments].state = 'ended'; },
    'commitment signature in progress': ({ views }) => { views[paths.commitmentSignature].state = 'pending'; },
    'no delivery': ({ session }) => { delete session.deliveryReady; },
    'no delivery evidence': ({ session }) => { delete session.deliveryEvidenceWork; },
    'unread delivery evidence': ({ session }) => { delete session.deliveryEvidenceWork.receipt; },
    'another payment': ({ session }) => { session.nativeEvidenceWork.txHash = hash; },
    'no payment': ({ session, row }) => { row.tx = null; session.nativeEvidenceWork.txHash = null; },
    'unbound settlement': ({ session }) => { session.settlementBound = false; },
    'unclear settlement': ({ session }) => { session.settlementCredit = 'indeterminate'; },
    'another Agreement': ({ session }) => { session.agreementHash = hash; },
    'open place': ({ row }) => { row.record = row.record.replace('"returned"', '"open"'); },
    'absent session': ({ source }) => { source.agent.durableSessionOf = () => undefined; },
  })) assert.throws(() => read(change), undefined, name);
});

// The two journals as their tables: `main` is the transport journal and holds the lists, `artifacts` the artifact journal.
function tables(t, f) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`ATTACH ':memory:' AS artifacts; CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE main.records(key TEXT PRIMARY KEY, digest TEXT); CREATE TABLE artifacts.records(key TEXT PRIMARY KEY, digest TEXT)`);
  const indexes = [['main', f.transport], ['artifacts', f.artifacts]].map(([schema, rows], i) => {
    const insert = db.prepare(`INSERT INTO ${schema}.records VALUES (?, ?)`);
    for (const row of rows) insert.run(row.key, digest([row.key, row.facts]));
    return [String(i), new Map(rows.map(row => [row, digest([row.key, row.facts])]))];
  });
  const lists = () => db.prepare('SELECT value FROM meta ORDER BY key').all().map(row => JSON.parse(row.value));
  const file = (groups = f.groups(), held = () => true) => { db.exec('BEGIN IMMEDIATE'); commitMembership(db, groups, indexes, held); };
  const filed = () => [...f.transport.map(({ key }) => ['main', key]), ...f.artifacts.map(({ key }) => ['artifacts', key])].map(([schema, key]) => isFiledRow(db, schema, key));
  return { db, indexes, lists, file, filed };
}

test('the first list rolls back on interruption or a lost seller lock, and the retry commits both lists', t => {
  const f = finishedOrder(), { db, indexes, lists, file } = tables(t, f);
  db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON meta WHEN NEW.key GLOB 'archive/1/*' BEGIN SELECT RAISE(ROLLBACK, 'interrupted'); END`);
  assert.throws(() => file(), /interrupted/);
  assert.deepEqual(lists(), []);
  db.exec('DROP TRIGGER interrupt');
  assert.throws(() => file(undefined, () => false), /incomplete/);
  db.exec('ROLLBACK');
  assert.deepEqual(lists(), []);
  file();
  assert.deepEqual(lists().map(list => list.sort()), indexes.map(([, index]) => [...index.values()].sort()));
});

test('every row of a filed order is known to the shortening, also when one of the two lists is lost', t => {
  const f = finishedOrder(), { db, file, filed } = tables(t, f);
  assert.ok(filed().every(value => value === false));
  file();
  assert.ok(filed().every(value => value === true));
  db.prepare("INSERT INTO main.records VALUES ('other', ?)").run(hash);
  assert.equal(isFiledRow(db, 'main', 'other'), false);
  db.exec("DELETE FROM meta WHERE key GLOB 'archive/1/*'");
  assert.deepEqual(filed(), [...f.transport.map(() => true), ...f.artifacts.map(() => false)]);
});

test('half of a damaged list leaves its order charged and the next order is still filed', t => {
  const a = finishedOrder(), b = finishedOrder({ jobId: '01JKZHGB5Z01FM7HGPW9C1ZJTM', firstNonce: 6 });
  const both = { transport: [...a.transport, ...b.transport], artifacts: [...a.artifacts, ...b.artifacts], groups: () => [...a.groups(), ...b.groups()] };
  const { db, lists, file } = tables(t, both);
  file(a.groups());
  db.exec("DELETE FROM meta WHERE key GLOB 'archive/1/*'");
  const half = lists();
  file();
  assert.equal(lists().length, 3);
  assert.ok(lists().some(list => list.join() === half[0].join()));
});

for (const missing of [0, 1]) test('losing the ' + SELLER_ISSUANCE_JOURNALS[missing] + ' list charges only the damaged order after reopen', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dacs-lists-'));
  const open = mode => SELLER_ISSUANCE_JOURNALS.slice(0, 2).map(name => openDurableWalletJournal({ path: join(directory, name), mode }));
  let journals = open('create');
  const close = () => { for (const journal of journals) journal.close(); };
  t.after(() => { close(); rmSync(directory, { recursive: true, force: true }); });
  const a = finishedOrder(), b = finishedOrder({ jobId: '01JKZHGB5Z01FM7HGPW9C1ZJTM', firstNonce: 6 });
  const stores = ['transport', 'artifacts'];
  const write = async order => {
    for (const [i, store] of stores.entries()) for (const { key, facts } of order[store]) await journals[i].put(key, facts);
  };
  const usage = () => journals.map(journal => journal.usage(journalRowFacts));
  const charges = ([transport, artifacts]) => walletJournalReport({ transport, artifacts, openOrders: [], artifactKinds: kinds, freeDisk: 1e10 })
    .stores.map(({ rowsUsed, bytesUsed }) => [rowsUsed, bytesUsed]);
  await write(a);
  const original = charges(usage());
  assert.deepEqual(original.map(([count]) => count), [30, 5, 5]);
  await write(b);
  const indexes = journals.map(({ journalId, path }, i) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const byKey = new Map(db.prepare('SELECT key, digest FROM records').all().map(row => [row.key, row.digest]));
      const store = stores[i];
      return [journalId, new Map([...a[store], ...b[store]].map(row => [row, byKey.get(row.key)]))];
    } finally { db.close(); }
  });
  const db = new DatabaseSync(journals[0].path);
  try {
    db.exec('BEGIN IMMEDIATE');
    commitMembership(db, a.groups(), indexes, () => true);
    assert.equal(db.prepare('DELETE FROM meta WHERE key GLOB ?').run('archive/' + journals[missing].journalId + '/*').changes, 1);
    db.exec('BEGIN IMMEDIATE');
    commitMembership(db, [...a.groups(), ...b.groups()], indexes, () => true);
  } finally { db.close(); }
  close();
  journals = open('open');
  const reopened = usage();
  assert.deepEqual(charges(reopened), original);
  for (const [i, store] of stores.entries()) {
    const { rows } = reopened[i];
    assert.deepEqual(rows.filter(row => !row.archived).map(row => row.key), a[store].map(row => row.key));
    assert.deepEqual(rows.filter(row => row.archived).map(row => row.key), b[store].map(row => row.key));
  }
});
