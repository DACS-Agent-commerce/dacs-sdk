// One slow paid order, with the same serialized clock, approval channel and scripted node as the replacement tests.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { assertReplacementReads, closeAt, overAt, slowNode, evidenceSeller, openEvidenceJournal } from './helpers/evidence-replacement-world.mjs';
import { evidenceOf, evidenceAdapter, evidenceChain, memoryJournal } from '../../dacs-client/test/helpers/evidence-write-chain.mjs';
import { createPaymentAskTurns } from '../src/dacs/payment-ask-turns.mjs';

const INPUT = evidenceOf('a'), READ = 45_000, LEASE = 300_000, MARGIN = 90_000;
const PREFIX = 'never-executed:', HELD = 'wallet_journal_conflict';
const request = journal => journal.ensureEvidence({ ...INPUT, authorize: () => true, expectedJournalId: journal.journalId });
const marks = db => db.prepare("SELECT value FROM journal_meta WHERE key LIKE 'never-executed:%' AND value <> 'number-unused'").all().map(row => JSON.parse(row.value));
const legacyMarks = db => db.prepare("UPDATE journal_meta SET value = 'number-unused' WHERE key LIKE 'never-executed:%'").run();
const liveRow = db => db.prepare('SELECT tx_hash, nonce_free FROM evidence_creates WHERE superseded_at IS NULL').get();
const counts = (n, delivered = 0) => ({ signatures: n, sends: n, records: delivered, deliveries: delivered });

// Stop the writer at the SQLite statement boundary. The next process opens the same file with its own wallet and reads.
if (process.argv[2] === 'stop-at-proof') {
  process.send('ready');
  const [{ directory, head, rows, at, when }] = await once(process, 'message');
  const storage = memoryJournal();
  for (const [key, value] of rows) await storage.put(key, value);
  const wallet = evidenceAdapter({ chain: evidenceChain({ reviewed: true, head }), journal: storage });
  const journal = openEvidenceJournal({ directory, wallet, readTimeoutMs: READ });
  const prepare = Database.prototype.prepare;
  let writes = 0;
  Database.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (sql.includes('INSERT OR REPLACE INTO journal_meta SELECT')) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        if (++writes === at && when === 'before') process.exit(71);
        const result = run(...args);
        if (writes === at && when === 'after') process.exit(72);
        return result;
      };
    }
    return statement;
  };
  await request(journal);
  throw new Error('proof save was not reached');
}

async function order(t, copies, ended = false, readMs = 400, readTimeoutMs = READ) {
  const s = await evidenceSeller(t, { readTimeoutMs }), calls = [];
  const { handle, fetchImpl } = s.chain;
  s.chain.handle = body => { calls.push(body.params[0]); return handle(body); };
  s.chain.fetchImpl = (...args) => { calls.push({ message: 'program' }); return fetchImpl(...args); };
  const node = slowNode(t, s, readMs);
  const run = createPaymentAskTurns({ keepMs: LEASE, monotonic: () => node.now });
  s.chain.onBroadcast = () => 'dropped';
  for (let n = 1; n <= copies; n++) {
    assert.equal(await s.ask(), 'submitted');
    s.chain.head = closeAt(s.chain.head);
    await s.ask();
    s.chain.head = overAt(s.chain.head);
  }
  if (ended) {
    const result = await s.journal.reconcilePaymentEvidence({ ...INPUT, attempt: { outcome: 'sent', answer: s.order('a').answer } });
    assert.equal(result.status, 'unsigned');
  }
  const db = new Database(join(s.directory, 'evidence.sqlite'));
  t.after(() => db.close());
  assert.deepEqual(s.counts(), counts(copies));
  assert.equal(marks(db).length, ended ? copies : copies - 1);
  s.chain.onBroadcast = () => {};
  const hashes = s.chain.broadcasts.map(tx => tx.hash);
  async function claim() {
    const start = node.now;
    calls.length = 0;
    let asked;
    s.approval.script.push(() => { asked = node.now; calls.push({ message: 'approval' }); });
    const answer = await node.run(() => run({ jobId: INPUT.jobId, asks: true, windowMs: () => start + LEASE - MARGIN - node.now }, async () => {
      await node.reads(5);
      const code = await s.ask('a', { recheck: () => node.reads(4) });
      await node.reads(4);
      return code;
    }));
    s.approval.script.length = 0;
    assert.ok(node.now - start <= LEASE);
    if (asked !== undefined) assert.ok(node.now - asked <= MARGIN);
    assert.equal(asked !== undefined, answer === 'submitted', 'only ask when the signing round fits');
    const count = key => calls.filter(({ message }) => message === key).length;
    const reads = (node.now - start) / node.readMs;
    assert.equal(reads, calls.length - count('approval') + (answer === 'submitted' ? 13 : 9));
    const measured = [reads, count('getBlockByNumber'), count('getTransactionHistory'), count('getTransactionStatus'), count('getTxByHash'), marks(db).length];
    console.log('claim', copies, ended ? 'ended' : 'live', node.readMs, answer, measured.join('/'), Object.values(s.counts()).join('/'));
    return { answer, measured };
  }
  return { s, db, node, hashes, calls, claim };
}

for (const at of [1, 2, 3]) for (const when of ['before', 'after']) {
  test(`reopening after a stop ${when} proof save ${at} reads only unfinished windows`, async t => {
    const { s, db, hashes, calls } = await order(t, 3);
    s.approval.script.push('refuse');
    await s.ask();
    assert.equal(marks(db).length, 3);
    legacyMarks(db);
    const child = fork(new URL(import.meta.url), ['stop-at-proof']);
    const exited = once(child, 'exit');
    await once(child, 'message');
    child.send({ directory: s.directory, head: s.chain.head, rows: [...s.wallet.journal.rows], at, when });
    assert.deepEqual(await exited, [when === 'before' ? 71 : 72, null]);
    const saved = at - Number(when === 'before');
    assert.equal(marks(db).length, saved);
    assert.deepEqual(liveRow(db), { tx_hash: hashes[2], nonce_free: 0 });
    await s.restart();
    calls.length = 0;
    assert.equal(await s.ask(), 'submitted');
    assert.equal(calls.filter(c => c.message === 'getTransactionHistory').length, 3 - saved);
    assert.deepEqual(s.counts(), counts(4, 1));
  });
}

test('two claims crossing the same save keep one replacement and send it once', async t => {
  const { s, db } = await order(t, 2);
  const second = openEvidenceJournal({ directory: s.directory, wallet: s.wallet, readTimeoutMs: READ });
  t.after(() => second.close());
  const results = await Promise.allSettled([request(s.journal), request(second)]);
  assert.ok(results.some(result => result.value?.status === 'submitted'));
  assert.equal(await s.ask(), 'recorded');
  assert.equal(marks(db).length, 2);
  assert.deepEqual(s.counts(), counts(3, 1));
});

test('a change to the live row during its window prevents the proof save', async t => {
  const { s, db } = await order(t, 1);
  s.chain.reply = message => {
    if (message === 'getTransactionHistory') db.prepare('UPDATE evidence_creates SET signed_transaction = signed_transaction || ?').run(' ');
  };
  await assert.rejects(request(s.journal), { code: HELD });
  assert.equal(marks(db).length, 0);
  assert.deepEqual(s.counts(), counts(1));
});

test('a projection saves nothing and its finished window cannot replace a fresh hash check', async t => {
  const { s, db, hashes, calls } = await order(t, 2);
  const hash = hashes[1], asks = s.approval.prepared.length;
  calls.length = 0;
  assert.equal((await s.journal.readSignedProjection(INPUT)).hash, hash);
  assert.equal(calls.filter(c => c.message === 'getTransactionHistory').length, 1);
  assert.equal(marks(db).length, 1);
  s.chain.reply = (message, data) => {
    if (message === 'getTxByHash' && data.hash === hash) return { result: 500, response: null };
  };
  await assert.rejects(request(s.journal), { code: HELD });
  assert.equal(s.approval.prepared.length, asks);
  assert.equal(marks(db).length, 1);
  assert.deepEqual(liveRow(db), { tx_hash: hash, nonce_free: 0 });
  assert.deepEqual(s.counts(), counts(2));
  s.chain.reply = () => undefined;
  assert.equal(await s.ask(), 'submitted');
  assert.deepEqual(s.counts(), counts(3, 1));
});

test('a failed proof save after rollback still asks for approval and leaves the remaining proofs for the next claim', async t => {
  const { s, db, hashes } = await order(t, 2);
  legacyMarks(db);
  const asked = s.approval.prepared.length;
  s.approval.script.push('refuse');
  // Fail only the first proof, leaving the older window writable.
  db.exec(`CREATE TRIGGER stop_save BEFORE INSERT ON journal_meta
    WHEN NEW.key = '${PREFIX}${hashes[1]}' AND NEW.value <> 'number-unused'
    BEGIN SELECT RAISE(ABORT, 'TEST failed proof save'); END`);
  await s.ask();
  assert.equal(s.approval.prepared.length, asked + 1);
  assert.deepEqual(marks(db), []);
  assert.deepEqual(s.counts(), counts(2));
  db.exec('DROP TRIGGER stop_save');
  assert.equal(await s.ask(), 'submitted');
  assert.equal(marks(db).length, 2);
  assert.deepEqual(s.counts(), counts(3, 1));
});

test('a drop that becomes pending during approval blocks replacement until the locked check also clears', async t => {
  const { s, db, hashes } = await order(t, 1);
  const [hash] = hashes;
  let state = 'dropped', pendingReads = 0;
  s.chain.reply = (message, data) => {
    if (message !== 'getTransactionStatus' || data.hash !== hash) return undefined;
    if (state === 'pending') pendingReads++;
    return { result: 200, response: { state }, extra: null, require_reply: false };
  };
  s.approval.script.push(() => { state = 'pending'; });
  assert.equal(await s.ask(), HELD);
  assert.ok(pendingReads > 0);
  assert.deepEqual(liveRow(db), { tx_hash: hash, nonce_free: 0 });
  assert.deepEqual(s.counts(), counts(1));
  state = 'dropped';
  assert.equal(await s.ask(), 'submitted');
  assert.equal(await s.ask(), 'recorded');
  assert.deepEqual(s.counts(), counts(2, 1));
  assert.notEqual(s.chain.broadcasts[1].hash, hash);
  assert.deepEqual(s.records(), [s.chain.broadcasts[1].hash]);
});

test('a saved live proof leaves the number and live row held until approval', async t => {
  const { s, db, hashes } = await order(t, 2);
  s.approval.script.push('refuse');
  await s.ask();
  assert.deepEqual(liveRow(db), { tx_hash: hashes[1], nonce_free: 0 });
  assert.deepEqual(s.counts(), counts(2));
  for (const { txHash, proof } of marks(db)) {
    const { number, hash, build } = (await s.wallet.reservation()).closedBlocks[txHash];
    assert.deepEqual(proof, { block: { number, hash }, build });
  }
  assert.equal(marks(db).length, 2);
  await s.restart();
  s.chain.spend();
  assert.equal(await s.ask(), 'submitted');
  assert.equal(s.chain.broadcasts.at(-1).content.nonce, 2);
  assert.deepEqual(s.counts(), counts(3, 1));
});

async function failedOrder(t) {
  const s = await evidenceSeller(t, { readTimeoutMs: READ });
  s.chain.onBroadcast = () => 'fails';
  await s.ask();
  const blockNumber = s.chain.head, hash = s.chain.broadcasts[0].hash;
  await s.ask('b');
  assert.equal(s.order('b').error?.code, 'signer_lane_busy');
  assert.deepEqual(s.counts(), counts(1));
  s.chain.onBroadcast = () => {};
  const height = overAt(blockNumber);
  s.chain.head = height;
  const db = new Database(join(s.directory, 'evidence.sqlite'));
  t.after(() => db.close());
  const failure = { state: 'failed', blockNumber, code: 'TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE',
    message: 'Reference block expired.', checkedThroughBlock: height, resultCommittedInBlock: blockNumber + 1 };
  const checkSaved = () => {
    const [mark] = marks(db);
    assert.equal(mark.txHash, hash);
    assert.deepEqual(mark.proof.failed.response, failure);
  };
  return { s, hash, db, failure, checkSaved };
}

for (const when of ['during approval', 'between claims', 'after reopening']) {
  test(`a failed CREATE is replaced once when the checked height advances ${when}`, async t => {
    const { s, hash, checkSaved } = await failedOrder(t);
    const advance = () => { checkSaved(); s.chain.later(); };
    if (when === 'during approval') s.approval.script.push(advance);
    else {
      s.approval.script.push('refuse');
      await s.ask();
      assert.deepEqual(s.counts(), counts(1));
      if (when === 'after reopening') await s.restart();
      advance();
    }
    assert.equal(await s.ask(), 'submitted');
    checkSaved();
    assert.notEqual(s.chain.broadcasts[1].hash, hash);
    assert.equal(await s.ask(), 'recorded');
    assert.deepEqual(s.counts(), counts(2, 1));
  });
}

for (const [change, alter] of [
  ['another block', status => { status.blockNumber++; status.resultCommittedInBlock++; }],
  ['an uncommitted result', status => { status.resultCommittedInBlock = null; }],
  ['missing coverage', status => { delete status.checkedThroughBlock; }],
  ['an included status', status => { status.state = 'included'; }],
  ['a dropped status', status => { status.state = 'dropped'; }],
  ['an unreadable reply', null],
]) {
  test(`a saved failure stays held on ${change}`, async t => {
    const { s, hash, db, failure, checkSaved } = await failedOrder(t);
    s.approval.script.push(() => {
      checkSaved();
      const response = { ...failure };
      alter?.(response);
      s.chain.reply = (message, data) => {
        if (message === 'getTransactionStatus' && data.hash === hash) {
          return alter ? { result: 200, response, extra: null, require_reply: false } : { result: 500, response: null };
        }
      };
    });
    assert.equal(await s.ask(), HELD);
    assert.deepEqual(liveRow(db), { tx_hash: hash, nonce_free: 0 });
    assert.deepEqual(s.counts(), counts(1));
    checkSaved();
    s.chain.reply = () => undefined;
    assert.equal(await s.ask(), 'submitted');
    assert.deepEqual(s.counts(), counts(2, 1));
  });
}

test('a saved failure is replaced once on a lower checked height', async t => {
  const { s, hash, failure, checkSaved } = await failedOrder(t);
  s.approval.script.push(() => {
    checkSaved();
    const response = { ...failure, checkedThroughBlock: failure.checkedThroughBlock - 1 };
    s.chain.reply = (message, data) => message === 'getTransactionStatus' && data.hash === hash
      ? { result: 200, response, extra: null, require_reply: false } : undefined;
  });
  assert.equal(await s.ask(), 'submitted');
  checkSaved();
  assert.notEqual(s.chain.broadcasts[1].hash, hash);
  assert.equal(await s.ask(), 'recorded');
  assert.deepEqual(s.counts(), counts(2, 1));
});

test('a saved earlier CREATE executed during approval becomes live again', async t => {
  const { s, db, hashes } = await order(t, 3);
  s.approval.script.push(() => s.chain.injectConfirmed(hashes[0]));
  assert.deepEqual(await request(s.journal), { status: 'applied', txHash: hashes[0] });
  assert.deepEqual(liveRow(db), { tx_hash: hashes[0], nonce_free: 0 });
  assert.ok(!marks(db).some(entry => entry.txHash === hashes[0]));
  await s.restart();
  assert.equal(await s.ask(), 'recorded');
  assert.deepEqual(s.counts(), counts(3, 1));
});

for (const damage of ['unreadable', 'other bytes', 'wrong block', 'old', 'missing']) {
  test(`the earlier window is proven again for a saved entry with ${damage} data`, async t => {
    const { s, db, hashes, calls } = await order(t, 3, true);
    const [first, second] = hashes.map(hash => marks(db).find(entry => entry.txHash === hash));
    first.proof.block.number += 1;
    const value = { unreadable: '{', 'other bytes': JSON.stringify(second), 'wrong block': JSON.stringify(first), old: 'number-unused' }[damage];
    if (value) db.prepare('UPDATE journal_meta SET value = ? WHERE key = ?').run(value, PREFIX + hashes[0]);
    else db.prepare('DELETE FROM journal_meta WHERE key = ?').run(PREFIX + hashes[0]);
    await s.restart();
    calls.length = 0;
    assert.equal(await s.ask(), 'submitted');
    assert.equal(calls.filter(c => c.message === 'getTransactionHistory').length, 1);
    assert.ok(calls.some(c => c.message === 'getBlockByNumber'));
    assert.equal(marks(db).length, 3);
    assert.deepEqual(s.counts(), counts(4, 1));
  });
}

for (const after of [false, true]) for (const change of ['status', 'body', 'contradiction', 'connection', 'build']) {
  test(`a changed ${change} ${after ? 'after' : 'before'} approval holds a saved CREATE`, async t => {
    const { s, hashes, calls } = await order(t, 3, true);
    const info = await s.wallet.readNetworkInfo();
    const disrupt = () => {
      s.chain.reply = (message, data) => {
        if (change === 'build' && message === 'getNetworkInfo') return {
          result: 200, response: { ...info, nodeVersion: { version: '0.9.8' } }, extra: null, require_reply: false,
        };
        if (data?.hash !== hashes[0]) return;
        if (change === 'connection' && message === 'getTxByHash') s.chain.connection = 'TEST-new-connection';
        if (change === 'contradiction' && message === 'getTxByHash') return { result: 200, response: { hash: hashes[0], status: 'confirmed' }, extra: null, require_reply: false };
        if ((change === 'status' && message === 'getTransactionStatus') || (change === 'body' && message === 'getTxByHash')) return { result: 500, response: null };
      };
    };
    const asks = s.approval.prepared.length;
    calls.length = 0;
    if (after) s.approval.script.push(disrupt); else disrupt();
    await assert.rejects(request(s.journal), { code: HELD });
    assert.equal(s.approval.prepared.length - asks, Number(after));
    assert.deepEqual(s.counts(), counts(3));
    assert.ok(!calls.some(c => c.message === 'getBlockByNumber'));
  });
}

test('a normal evidence purchase still reads ten times, confirms once and signs and sends once', async t => {
  const s = await evidenceSeller(t), calls = [], { handle, fetchImpl } = s.chain;
  s.chain.handle = body => { calls.push(body.params[0].extra ?? body.params[0].message); return handle(body); };
  s.chain.fetchImpl = (...args) => { calls.push('program'); return fetchImpl(...args); };
  assert.equal(await s.ask(), 'submitted');
  assert.equal(await s.ask(), 'recorded');
  assert.equal(calls.length, 12);
  assert.deepEqual(calls.slice(-2), ['confirmTx', 'broadcastTx']);
  assert.deepEqual(s.counts(), counts(1, 1));
});

for (const [ms, deadline] of [[3_000, READ], [2_000, 30_000]]) {
  test(`one dropped CREATE finishes over several claims at ${ms} ms per read within ${deadline} ms per wallet call`, async t => {
    const { claim, s } = await order(t, 1, false, ms, deadline);
    for (const blocks of [12, 12, 11, 8]) {
      const { answer, measured } = await claim();
      assert.equal(answer, HELD);
      assert.deepEqual([measured[1], measured[5]], [blocks, 0]);
      assert.ok((await s.wallet.reservation()).active.signed);
      assert.deepEqual(s.counts(), counts(1));
    }
    const saved = await claim();
    assert.equal(saved.answer, HELD);
    assert.deepEqual([saved.measured[1], saved.measured[2], saved.measured[5]], [1, 1, 1]);
    assert.deepEqual(s.counts(), counts(1));
    assert.equal((await claim()).answer, 'submitted');
    assert.deepEqual(s.counts(), counts(2, 1));
  });
}

// A finished proof survives a refused approval and a restart. By then the chain is past the end of the saved window.
async function savedThenRestarted(t) {
  const { s, db, hashes: [hash] } = await order(t, 1), end = s.chain.head;
  s.approval.script.push('refuse');
  await s.ask();
  assert.deepEqual([marks(db).length, s.counts()], [1, counts(1)]);
  await s.restart();
  s.chain.later(23);
  const held = async () => {
    const asks = s.approval.prepared.length;
    assert.equal(await s.ask(), HELD);
    assert.equal(s.approval.prepared.length, asks);
    assert.deepEqual([liveRow(db), s.counts()], [{ tx_hash: hash, nonce_free: 0 }, counts(1)]);
  };
  const replacedOnce = async () => {
    assert.equal(await s.ask(), 'submitted');
    assert.equal(await s.ask(), 'recorded');
    assert.deepEqual(s.counts(), counts(2, 1));
  };
  return { s, hash, end, held, replacedOnce };
}

for (const state of ['dropped', 'unknown']) {
  test(`a saved proof of a write reported ${state} waits after a restart until the search reaches the new head`, async t => {
    const { s, hash, end, held, replacedOnce } = await savedThenRestarted(t);
    let searched = end;
    s.chain.reply = (message, data) => {
      if (data?.hash !== hash) return;
      if (message === 'getTransactionStatus' && state === 'dropped') return { result: 200, response: { state }, extra: null, require_reply: false };
      if (message === 'getTxByHash') return { result: 404, response: null, extra: { reason: 'not_found', checkedThroughBlock: searched }, require_reply: false };
    };
    await held();
    searched = s.chain.head - 1;
    await held();
    searched = s.chain.head;
    await replacedOnce();
  });
}

for (const change of ['connection', 'build']) {
  test(`a saved proof stays held when the ${change} changes after its address read`, async t => {
    const { s, held, replacedOnce } = await savedThenRestarted(t), { fetchImpl } = s.chain, { connection } = s.chain;
    const info = await s.wallet.readNetworkInfo();
    let read = false;
    s.chain.fetchImpl = (...args) => { read = true; return fetchImpl(...args); };
    s.chain.reply = message => {
      if (!read || message !== 'getNetworkInfo') return;
      if (change === 'connection') s.chain.connection = 'TEST-new-connection';
      else return { result: 200, response: { ...info, nodeVersion: { version: '0.9.8' } }, extra: null, require_reply: false };
    };
    await held();
    assert.equal(read, true);
    s.chain.reply = () => undefined;
    s.chain.connection = connection;
    await replacedOnce();
  });
}

// Serialized waits per claim, including five surrounding reads before, four after and four at the send.
// Three copies hold at 2 s. At 3 s only two copies with the last one ended fit.
const delays = [400, 800, 1_000, 1_200, 1_400, 2_000, 3_000];
for (const [copies, ended, old, budgets] of [
  [2, false, false, [[99], [99], [99], [76, 61], [71, 61], [66, 79], [49, 49, 38, 27]]],
  [2, true,  false, [[55], [55], [55], [55], [55], [55], [55]]],
  [3, false, false, [[114], [114], [114], [84, 76], [79, 76], [74, 53, 35, 35], [57, 57, 46, 35]]],
  [3, true,  false, [[70], [70], [70], [70], [70], [34, 34, 34], [34, 34, 34]]],
  [2, false, true, [[111], [111], [111], [88, 61], [83, 61], [78, 79], [57, 54, 38, 27]]],
  [2, true,  true, [[79], [79], [79], [50, 55], [50, 55], [50, 55], [42, 36, 55]]],
  [3, false, true, [[138], [97, 76], [97, 76], [108, 40, 76], [98, 40, 76], [82, 62, 35, 35], [58, 58, 47, 36, 35]]],
  [3, true,  true, [[106], [70, 70], [70, 70], [70, 75], [65, 75], [57, 46, 34, 34], [43, 40, 42, 39, 34]]],
]) for (const [index, ms] of delays.entries()) {
  test(`${copies} copies, last ${ended ? 'ended' : 'live'}, ${old ? 'legacy' : 'current'} marks, ${ms} ms per read`, async t => {
    const { s, db, hashes, calls, claim } = await order(t, copies, ended, ms);
    if (old) legacyMarks(db);
    const approvals = s.approval.prepared.length;
    const expected = budgets[index], held = (copies === 3 && ms >= 2_000) || (!ended && ms === 3_000);
    for (const [turn, reads] of expected.entries()) {
      const before = marks(db), complete = !held && turn === expected.length - 1;
      const { answer, measured } = await claim();
      assert.equal(measured[0], reads);
      assert.equal(answer, complete ? 'submitted' : HELD);
      assert.deepEqual(s.counts(), complete ? counts(copies + 1, 1) : counts(copies));
      assert.ok(measured[5] >= before.length);
      if (held) {
        const saved = ms === 2_000 ? (ended ? (old ? [2, 3, 3, 3] : [3, 3, 3]) : [old ? 1 : 2, 3, 3, 3])
          : copies === 2 ? (old ? [0, 1, 2, 2] : [1, 1, 2, 2])
          : old ? (ended ? [0, 2, 2, 3, 3] : [0, 1, 2, 3, 3]) : (ended ? [3, 3, 3] : [2, 2, 3, 3]);
        assert.equal(measured[5], saved[turn]);
        if (!ended) assert.deepEqual(liveRow(db), { tx_hash: hashes.at(-1), nonce_free: 0 });
        if (copies === 2 && old && turn === 1) {
          assert.deepEqual(marks(db).map(mark => mark.txHash), [hashes[0]], 'only the earlier window finished');
        }
      }
      if (before.length === copies) assert.deepEqual(measured.slice(1, 3), [Number(complete && !ended), 0]);
      if (!complete) continue;
      assert.equal(measured[5], copies);
      assertReplacementReads(calls, hashes);
    }
    if (held) {
      assert.match(s.order('a').error.message, /stays held on every check/);
      // Outside the slow clock the same node can finish the reads within the deadline.
      calls.length = 0;
      s.approval.script.push(() => { calls.push({ message: 'approval' }); });
      assert.equal(await s.ask(), 'submitted');
      assert.equal(marks(db).length, copies);
      assertReplacementReads(calls, hashes);
      assert.deepEqual(s.counts(), counts(copies + 1, 1));
    }
    assert.equal(s.approval.prepared.length, approvals + 1);
  });
}

// The four rows that hold at 2 s.
for (const [ended, old] of [[false, false], [true, false], [false, true], [true, true]]) {
  test(`3 copies, last ${ended ? 'ended' : 'live'}, ${old ? 'legacy' : 'current'} marks, held at 2000 ms per read go on with one send at 1400 ms`, async t => {
    const { s, db, node, hashes, calls, claim } = await order(t, 3, ended, 2_000);
    if (old) legacyMarks(db);
    const approvals = s.approval.prepared.length;
    for (let turn = 1; turn <= 4; turn++) {
      assert.equal((await claim()).answer, HELD);
      assert.deepEqual(s.counts(), counts(3));
    }
    assert.equal(s.approval.prepared.length, approvals);
    node.readMs = 1_400;
    assert.equal((await claim()).answer, 'submitted');
    assert.equal(marks(db).length, 3);
    assertReplacementReads(calls, hashes);
    assert.deepEqual(s.counts(), counts(4, 1));
    assert.equal(await s.ask(), 'recorded');
    assert.deepEqual(s.counts(), counts(4, 1));
    assert.equal(s.approval.prepared.length, approvals + 1);
  });
}

// A Deliverable uses its own admission and marker with the same signed CREATE journal.
async function delivery(t) {
  const { createDeliverableWalletJournal } = await import('../src/dacs/deliverable-wallet-journal.mjs');
  const { withDirectPaymentCreate } = await import('../src/dacs/seller-payment-resume.mjs');
  const { deliverableInput, walletChain } = await import('./helpers/payment-evidence-wallet-chain.mjs');
  const { readInactiveForkNetworkInfo } = await import('./helpers/network-info.mjs');
  const s = await evidenceSeller(t), path = join(s.directory, 'delivery.sqlite');
  const node = walletChain(), input = deliverableInput(node.claim), sends = [], windows = [], checks = [];
  const grant = () => ({ approval: { release() {} } });
  let approval = grant, journal;
  const open = () => createDeliverableWalletJournal({
    path, readTimeoutMs: READ, readNetworkInfo: readInactiveForkNetworkInfo,
    approveAhead: () => approval(), approveSendAhead: grant, signCreate: data => node.signCreate(data),
    broadcast: ({ txHash }) => sends.push(txHash), readAccountNonce: () => node.accountNonce(),
    readTransactionState({ txHash }, { closing }) {
      const state = node.readState(txHash);
      if (state.state !== 'never-executed') return state;
      if (closing) { checks.push(txHash); return state; }
      windows.push(txHash);
      return { ...state, proof: { block: { number: 111, hash: 'ab'.repeat(32) }, build: '1.0.0-rc.33' } };
    },
  });
  journal = open();
  const db = new Database(path);
  t.after(() => { db.close(); journal.close(); });
  const submit = () => withDirectPaymentCreate({ jobId: input.jobId }, () => journal.submitAuthorized({
    ...input, paymentCreateAdmission: 'direct', expectedJournalId: journal.journalId,
  }, () => true));
  return { db, node, sends, windows, checks, submit, approve(fn = grant) { approval = fn; }, restart() { journal.close(); journal = open(); } };
}

for (const outcome of ['replace', 'restore', 'damaged']) {
  test(`a Deliverable retains a finished proof across a refused approval and reopen, then can ${outcome === 'damaged' ? 'repair damaged data' : outcome}`, async t => {
    const d = await delivery(t);
    const { reconciliationId: first } = await d.submit();
    d.node.proveOver(first);
    d.approve(() => { throw new Error('approval declined'); });
    await assert.rejects(d.submit(), /approval declined/);
    assert.deepEqual(d.windows, [first]);
    assert.deepEqual(d.sends, [first]);
    assert.deepEqual(marks(d.db).map(item => item.txHash), [first]);
    if (outcome === 'damaged') legacyMarks(d.db);
    d.approve();
    d.restart();
    const { reconciliationId: second } = await d.submit();
    assert.notEqual(first, second);
    assert.deepEqual(d.windows, outcome === 'damaged' ? [first, first] : [first]);
    assert.deepEqual(d.checks, outcome === 'damaged' ? [first] : [first, first]);
    if (outcome === 'restore') {
      d.node.proveOver(second);
      d.node.land(first);
      assert.deepEqual(await d.submit(), { status: 'accepted', reconciliationId: first });
      d.restart();
      assert.deepEqual(await d.submit(), { status: 'accepted', reconciliationId: first });
    }
    assert.deepEqual(d.sends, [first, second]);
    assert.equal(Object.keys(d.node.chain.signed).length, 2);
  });
}
