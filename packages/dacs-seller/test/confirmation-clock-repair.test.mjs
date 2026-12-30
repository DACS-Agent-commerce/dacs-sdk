import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { confirmationWait } from '../src/dacs/confirmation-wait.mjs';
import { confirmationDue } from '../src/devnet-demo/job-create-continuation.mjs';
import { approvingChainJournal } from './helpers/payment-evidence-test-journals.mjs';
import { evidenceInput, walletChain } from './helpers/payment-evidence-wallet-chain.mjs';

for (const [label, tries, count] of [
  ['a clock rollback', { count: 1, lastAt: 9_000_000 }, 1],
  ['an unreadable time', { count: 0, lastAt: 'lost' }, 0],
]) {
  const gap = 600_000 * 2 ** count;
  test(`an active artifact wait after ${label} takes one full gap`, () => {
    const retained = { confirmationTries: tries };
    const save = mark => { retained.confirmationTries = mark; };
    assert.equal(confirmationDue(retained, 100), false);
    assert.deepEqual(retained.confirmationTries, tries);
    assert.equal(confirmationDue(retained, 100, save), false);
    assert.deepEqual(retained.confirmationTries, { count, lastAt: 100 });
    assert.equal(confirmationDue(retained, 99 + gap, save), false);
    assert.equal(confirmationDue(retained, 100 + gap, save), true);
  });

  test(`a proven replacement after ${label} waits across journal restart`, async t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'confirmation-clock-')));
    const path = join(dir, 'journal.sqlite'), node = walletChain(), input = evidenceInput(node.claim);
    let at = 100;
    const open = () => approvingChainJournal(path, node, { now: () => at });
    let wallet = open();
    const db = new DatabaseSync(path);
    t.after(() => { db.close(); wallet.close(); rmSync(dir, { recursive: true, force: true }); });
    const ask = () => wallet.ensureEvidence({ ...input, expectedJournalId: wallet.journalId,
      authorize: () => true, recheck: async () => {} });
    const { txHash } = await ask();
    node.proveOver(txHash);
    db.prepare('UPDATE journal_meta SET value = ? WHERE key = ?')
      .run(JSON.stringify({ ...tries, code: 'confirm_rejected' }), `confirmation-wait:${txHash}`);
    const held = { code: 'outcome_unknown', message: /previous CREATE is waiting/ };
    await assert.rejects(ask(), held);
    wallet.close();
    wallet = open();
    const expected = count ? { count, lastAt: at, code: 'confirm_rejected' } : { count, lastAt: at, code: null, waiting: true };
    assert.deepEqual(confirmationWait(db, txHash), expected);
    at += gap - 1;
    await assert.rejects(ask(), held);
    assert.deepEqual(confirmationWait(db, txHash), expected);
    assert.deepEqual([Object.keys(node.chain.signed), node.chain.sent], [[txHash], [txHash]]);
    // Reopening just before the gap expires must not start another wait.
    wallet.close();
    wallet = open();
    await assert.rejects(ask(), held);
    assert.deepEqual(confirmationWait(db, txHash), expected);
    at++;
    const next = await ask();
    assert.notEqual(next.txHash, txHash);
    assert.deepEqual(Object.keys(node.chain.signed), [txHash, next.txHash]);
    assert.deepEqual(node.chain.sent, [txHash, next.txHash]);
  });
}
