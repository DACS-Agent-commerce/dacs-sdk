import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { unsentWriteWorld } from './helpers/unsent-write-world.mjs';

async function prepared(t) {
  const w = await unsentWriteWorld(t);
  const lease = await w.lease(), tx = await w.payment(1), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  return { w, tx, confirmation };
}

const stages = async w => (await w.rows()).map(([, row]) => row.stage);
const sent = w => w.chain.broadcasts.map(row => row.hash);

// Exercise both orders of failure. On START the lane cut leaves an answered intent.
async function cutAnswer(t) {
  for (const prefix of ['devnet/native-transfer/', 'devnet/native-wallet/']) {
    const { w, tx, confirmation } = await prepared(t);
    const db = new DatabaseSync(w.journal().path);
    try {
      db.exec(`CREATE TRIGGER cut BEFORE UPDATE ON records WHEN instr(NEW.key, '${prefix}') = 1
        AND instr(NEW.value, '"stage":"broadcast-accepted"') BEGIN SELECT RAISE(ABORT, 'TEST-cut'); END`);
      await assert.rejects(w.broadcast(confirmation), { code: 'journal-error' });
    } finally { db.exec('DROP TRIGGER IF EXISTS cut'); db.close(); }
    await w.restart();
    assert.deepEqual(await stages(w), ['broadcast-started', 'broadcast-started'], prefix);
    assert.deepEqual(sent(w), [tx.hash]);
    assert.equal((await w.records(tx)).at(-1).state, 'dispatch-unknown');
    await assert.rejects(w.lease(), { code: 'outcome_unknown' });
  }
}
test('either answer row failing rolls back the full pair and holds the payment across restart', cutAnswer);

test('a started payment can only be answered under its own lock against both unchanged revisions', async t => {
  const { w, tx, confirmation } = await prepared(t);
  const journal = w.journal(), pair = journal.putPaymentPair;
  journal.putPaymentPair = (...args) => {
    if (args[2].stage !== 'broadcast-started') throw new Error('TEST-cut');
    return pair(...args);
  };
  await assert.rejects(w.broadcast(confirmation), /TEST-cut/);
  const [[lane, started], [intent]] = await w.rows();
  const answer = { ...started, stage: 'broadcast-accepted' };
  const write = () => pair(lane, intent, answer);
  await assert.rejects(write(), { code: 'journal-fenced' });
  for (const key of [lane, intent]) {
    await w.plant(key, { ...started, revision: 2 });
    const before = await w.rows();
    await assert.rejects(journal.withWalletLock(lane, write), { code: 'journal-fenced' });
    assert.deepEqual(await w.rows(), before);
    await w.plant(key, started);
  }
  await journal.withWalletLock(lane, write);
  assert.deepEqual(await w.rows(), [[lane, answer], [intent, answer]]);
  assert.deepEqual(sent(w), [tx.hash]);
});

test('a journal view without paired writes is refused before confirmation', async t => {
  const w = await unsentWriteWorld(t);
  const journal = new Proxy({}, { get: (_, key) => key === 'putPaymentPair' ? undefined : w.journal()[key] });
  await w.restart({ journal });
  await w.lease();
  const tx = await w.payment(1);
  await assert.rejects(w.confirm(tx), { code: 'journal_error' });
  assert.deepEqual(sent(w), []);
  assert.deepEqual(await w.rows(), []);
});

for (const index of [0, 1]) {
  const target = index ? 'intent' : 'lane';
  for (const phase of ['start', 'answer']) {
    test('a change to the ' + target + ' fences the ' + phase + ' commit', async t => {
      const { w, tx, confirmation } = await prepared(t);
      const journal = w.journal(), pair = journal.putPaymentPair;
      let changed;
      journal.putPaymentPair = async (...args) => {
        if ((args[2].stage === 'broadcast-started') === (phase === 'start')) {
          changed = { ...await journal.get(args[index]), revision: 2 };
          await journal.put(args[index], changed);
        }
        return pair(...args);
      };
      await assert.rejects(w.broadcast(confirmation), { code: 'journal-fenced' });
      await w.restart();
      assert.deepEqual(await w.journal().get((await w.rows())[phase === 'start' ? 0 : index][0]), changed);
      assert.equal((await w.rows()).length, phase === 'start' ? 1 : 2);
      assert.deepEqual(sent(w), phase === 'start' ? [] : [tx.hash]);
    });
  }
}

test('even a later change after exact start readback stops the request', async t => {
  const { w, confirmation } = await prepared(t);
  const journal = w.journal(), get = journal.get;
  let changed;
  journal.get = async key => {
    const row = await get(key);
    if (!changed && key.startsWith('devnet/native-wallet/') && row?.stage === 'broadcast-started') {
      changed = { ...row, revision: 2 };
      await journal.put(key, changed);
    }
    return row;
  };
  await assert.rejects(w.broadcast(confirmation), { code: 'journal_error' });
  assert.deepEqual((await w.rows())[0][1], changed);
  assert.deepEqual(sent(w), []);
});

for (const failHistory of [false, true]) {
  test('a withheld payment keeps both starts if ' + (failHistory ? 'history' : 'the lane update') + ' fails', async t => {
    const { w, tx, confirmation } = await prepared(t);
    const journal = w.journal(), put = journal.put, pair = journal.putPaymentPair;
    // Stop immediately after the retained start, on both journal interfaces.
    const stop = row => { if (row.stage === 'broadcast-started') w.stopped = true; };
    journal.put = async (key, row) => { await put(key, row); stop(row); };
    journal.putPaymentPair = async (...args) => { await pair(...args); stop(args[2]); };
    const append = w.history.append;
    w.history.append = record => {
      if (failHistory && record.state === 'dispatch-withheld') throw new Error('TEST-history-cut');
      return append(record);
    };
    const db = new DatabaseSync(journal.path);
    try {
      if (!failHistory) db.exec(`CREATE TRIGGER cut BEFORE UPDATE ON records WHEN instr(NEW.key, 'devnet/native-wallet/') = 1
        AND instr(NEW.value, '"withheld":true') BEGIN SELECT RAISE(ABORT, 'TEST-cut'); END`);
      await assert.rejects(w.broadcast(confirmation), { code: 'writes_stopped' });
    } finally { db.exec('DROP TRIGGER IF EXISTS cut'); db.close(); }
    await w.restart();
    assert.deepEqual(await stages(w), ['broadcast-started', 'broadcast-started']);
    assert.equal((await w.records(tx)).at(-1).state, failHistory ? 'dispatch-started' : 'dispatch-withheld');
    assert.deepEqual(sent(w), []);
  });
}
