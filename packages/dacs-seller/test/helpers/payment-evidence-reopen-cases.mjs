// The same paid order after a restart. Both processes use the same two databases, operator ledger and scripted chain.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { openDurableWalletJournal } from '../../../dacs-client/src/wallet/durable-journal.mjs';
import { address, evidenceAdapter, evidenceChain, evidenceOf, signText } from '../../../dacs-client/test/helpers/evidence-write-chain.mjs';
import { recordingApproval } from '../../../dacs-client/test/helpers/payment-evidence-approval-double.mjs';
import { closeAt, FIRST_BLOCK, openEvidenceJournal, overAt } from './evidence-replacement-world.mjs';

const order = evidenceOf('a');
const ask = (journal, recheck) => journal.ensureEvidence({ ...order, expectedJournalId: journal.journalId, authorize: () => true, recheck });

// Start both commands only after both journals are open. Wait for the children to close the files before inspecting them.
// With `refused` (the child's CUT) the first command sends while the second one has read the chain and waits for the lock, and SQLite
// refuses the commit of the first one's answer. The approval check just before its send holds the first command until the second one
// has read, so both get a longer read time.
async function resumeTogether(directory, chain, approval, refused) {
  const targets = { ...approval, handle: chain.handle, program: async (url) => {
    const reply = await chain.fetchImpl(url);
    return { status: reply.status, body: await reply.json() };
  } };
  const read = Promise.withResolvers();
  const sellers = [0, 1].map((index) => {
    const child = fork(new URL('./evidence-replacement-child.mjs', import.meta.url), refused ? [directory, '20000', index === 0 ? refused : 'none'] : [directory]);
    const ready = Promise.withResolvers(), done = Promise.withResolvers();
    let result;
    child.on('message', async ({ id, target, args }) => {
      if (target === 'ready') return ready.resolve();
      if (target === 'done') { result = args[0]; return; }
      if (refused && index === 0 && target === 'confirm') { start(1); await read.promise; }
      try { child.send({ id, value: await targets[target](...args) }); }
      catch (error) { child.send({ id, error: { code: error.code, message: error.message } }); }
      if (index === 1 && target === 'handle' && args[0].params[0].message === 'getTransactionStatus') read.resolve();
    });
    child.once('error', ready.reject);
    child.once('exit', (code) => {
      if (code === 0 && result) done.resolve(result);
      else {
        const error = new Error(`TEST evidence command exited with ${code}`);
        ready.reject(error);
        done.reject(error);
      }
    });
    return { child, ready: ready.promise, done: done.promise };
  });
  const commands = Promise.all(sellers.map(s => s.done)), started = new Set();
  const start = (index) => { if (!started.has(index)) { started.add(index); sellers[index].child.send({ id: 'go' }); } };
  try {
    await Promise.race([Promise.all(sellers.map(s => s.ready)), commands]);
    start(0);
    // A first command that ends before its approval check still lets the second one run, so that both answers are shown.
    if (refused) await sellers[0].done;
    start(1);
    return await commands;
  } finally {
    for (const { child } of sellers) if (child.connected) child.kill();
  }
}

const cases = [
  { stop: 'the key gives no answer', cut: 'key', fresh: 1 },
  { stop: 'the signed bytes have no reservation save', cut: 'unsigned', fresh: 1 },
  { stop: 'only the reservation has the signed bytes', cut: 'bound', fresh: 0 },
  { stop: 'the journal awaits the last payment check', cut: 'kept', fresh: 0 },
  { stop: 'the send has no answer', cut: 'lost', fresh: 0 },
  { stop: 'the send has no answer and a short read meets the commit of the resend', cut: 'lost', fresh: 0, refused: 'answer-once' },
  { stop: 'the send has no answer and neither command can report the resend', cut: 'lost', fresh: 0, refused: 'answer' },
  { stop: 'the chain proves the kept write is over', cut: 'over', fresh: 1 },
];

// The ordinary lost-send races, and one refused commit, must still report one submission. Only a reader that stays loses the answer.
const RESUMED = ['applied + submitted', 'outcome_unknown + submitted', 'submitted + wallet_journal_busy', 'SQLITE_BUSY + submitted'];

for (const { stop, cut, fresh, refused } of cases) {
  test(`two commands after restart read back one payment record when ${stop}`, { timeout: 60_000 }, async t => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-reopen-')));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const chain = evidenceChain({ reviewed: true }), approval = recordingApproval(), path = join(directory, 'reservations.sqlite');
    const store = openDurableWalletJournal({ path, mode: 'create' });
    const pause = () => { throw new Error('TEST waiting for evidence'); };
    const signer = { address, signHex: cut === 'key' ? pause : signText };
    const wallet = evidenceAdapter({ chain, approval, journal: store, signer });
    const journal = openEvidenceJournal({ directory, wallet });
    const id = journal.journalId;
    let kept, bound, discarded;
    try {
      if (cut === 'unsigned') {
        const put = store.put;
        store.put = async (name, value) => {
          if (value.active?.signed) { discarded = value.active.signed; pause(); }
          return put(name, value);
        };
      }
      if (cut === 'bound') {
        const db = new Database(join(directory, 'evidence.sqlite'));
        try { db.exec("CREATE TRIGGER await_save BEFORE INSERT ON evidence_creates BEGIN SELECT RAISE(ABORT, 'TEST awaiting save'); END"); }
        finally { db.close(); }
      }
      if (cut === 'over' || cut === 'lost') chain.onBroadcast = () => 'dropped';
      if (cut === 'lost') {
        const handle = chain.handle;
        chain.handle = async body => {
          const answer = await handle(body);
          if (body.params[0].extra === 'broadcastTx') pause();
          return answer;
        };
        try { await assert.rejects(ask(journal)); } finally { chain.handle = handle; }
      } else if (cut === 'over') {
        await ask(journal);
        chain.head = closeAt(FIRST_BLOCK);
        await wallet.adapter.readTransactionState({ txHash: chain.broadcasts[0].hash });
        chain.head = overAt(chain.head);
      } else {
        await assert.rejects(ask(journal, cut === 'kept' ? pause : undefined));
      }
      if (cut === 'bound') {
        const db = new Database(join(directory, 'evidence.sqlite'));
        try { db.exec('DROP TRIGGER await_save'); } finally { db.close(); }
      }
      kept = await journal.readSignedProjection(order);
      bound = (await wallet.reservation()).active?.signed;
      assert.equal(wallet.signatures, 1, 'the first command reached the key once');
      if (cut === 'unsigned') assert.ok(discarded?.projectionText);
      assert.equal(Boolean(bound), !['key', 'unsigned'].includes(cut));
      assert.equal(Boolean(kept), ['kept', 'lost', 'over'].includes(cut));
      if (kept) assert.deepEqual(kept, JSON.parse(bound.projectionText));
      assert.equal(chain.broadcasts.length, ['lost', 'over'].includes(cut) ? 1 : 0);
      assert.deepEqual(chain.programs(order.logicalAddress), []);
    } finally { journal.close(); store.close(); }

    chain.onBroadcast = () => {};
    // The restarted owner recovers the signer before it admits either command.
    const reopened = openDurableWalletJournal({ path, mode: 'open' });
    try {
      const owner = evidenceAdapter({ chain, approval, journal: reopened });
      await owner.reservations.recover({ stateOwnership: { directory, held: async () => true } });
      if (cut === 'lost') {
        // Losing the answer leaves both indexes empty. That alone cannot authorize a resend.
        const before = await owner.reservation();
        assert.equal(before.active.signed.referenceBlock, FIRST_BLOCK);
        assert.equal(before.active.finalDispatch, undefined);
        const retry = openEvidenceJournal({ directory, wallet: owner });
        try { await assert.rejects(ask(retry), { code: 'retained_transaction_invalid' }); }
        finally { retry.close(); }
        assert.deepEqual(await owner.reservation(), before);
        assert.deepEqual(chain.broadcasts, [kept]);

        // Both commands may now see a positive drop for these bytes, only until inclusion.
        chain.reply = (message, data) => message === 'getTransactionStatus' && data.hash === kept.hash
          && !chain.programs(order.logicalAddress).includes(kept.hash)
          ? { result: 200, response: { state: 'dropped' }, extra: null, require_reply: false } : undefined;
      }
      if (cut === 'key' || cut === 'unsigned') {
        // Recovery keeps a possible key call. A first retry records its closing block.
        const { active } = await owner.reservation();
        assert.equal(active.keyCall.closing, null);
        chain.head = closeAt(active.keyCall.referenceBlock);
        await assert.rejects(owner.adapter.signCreate(order), { code: 'signer_lane_busy' });
        assert.deepEqual((await owner.reservation()).active.keyCall.closing, {
          block: { number: chain.head, hash: chain.blockHash(chain.head) }, build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a',
        });
        assert.deepEqual([approval.settlements.length, chain.broadcasts.length], [0, 0]);
        chain.head = overAt(chain.head);
      }
      assert.equal(owner.signatures, 0);
    } finally { reopened.close(); }
    const answers = await resumeTogether(directory, chain, approval, refused);
    assert.equal(answers[0].signatures + answers[1].signatures, fresh, JSON.stringify(answers));
    const [record] = chain.programs(order.logicalAddress);
    const unreported = refused === 'answer';
    if (unreported) {
      assert.ok(record, JSON.stringify(answers));
      assert.deepEqual(answers.map(a => a.code), ['wallet_journal_busy', 'outcome_unknown'], JSON.stringify(answers));
    } else {
      assert.ok(record && answers.some(answer => answer.txHash === record), JSON.stringify(answers));
    }
    assert.deepEqual(chain.programs(order.logicalAddress), [record]);
    const live = chain.broadcasts.slice(cut === 'over' ? 1 : 0);
    if (cut === 'lost') {
      assert.equal(live.length, 2, 'one lost send and one resend of the retained bytes');
      if (!unreported) {
        assert.equal(answers.filter(a => a.status === 'submitted' && a.txHash === kept.hash).length, 1, JSON.stringify(answers));
        const outcome = answers.map(a => a.status ?? a.code).sort().join(' + ');
        assert.ok(RESUMED.includes(outcome), JSON.stringify(answers));
      }
      for (const { txHash } of answers) assert.ok(txHash === undefined || txHash === kept.hash, JSON.stringify(answers));
    }
    if (cut === 'key' || cut === 'unsigned') assert.equal(live.length, 1);
    assert.equal(live.length > 0, true);
    for (const tx of live) {
      assert.equal(tx.hash, record);
      assert.deepEqual(tx, fresh ? live[0] : JSON.parse(bound.projectionText));
    }
    if (cut === 'over') {
      assert.notEqual(record, kept.hash);
      chain.makeBlock([kept.hash]);
      assert.deepEqual(chain.programs(order.logicalAddress), [record]);
    }
    const last = openDurableWalletJournal({ path, mode: 'open' });
    const reader = evidenceAdapter({ chain, approval, journal: last });
    const evidence = openEvidenceJournal({ directory, wallet: reader });
    try {
      assert.equal(evidence.journalId, id);
      assert.deepEqual(await evidence.readSignedProjection(order), live[0]);
      const sent = chain.broadcasts.length;
      assert.deepEqual(await ask(evidence), { status: 'applied', txHash: record });
      assert.deepEqual([reader.signatures, chain.broadcasts.length], [0, sent]);
    } finally { evidence.close(); last.close(); }
  });
}
