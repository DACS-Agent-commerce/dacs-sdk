import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import DatabaseSync from 'better-sqlite3';
import { createPaymentEvidenceWalletJournal } from '../src/dacs/payment-evidence-wallet-journal.mjs';
import { confirmationWait } from '../src/dacs/confirmation-wait.mjs';
import { approvingChainJournal } from './helpers/payment-evidence-test-journals.mjs';
import { evidenceInput, newWalletChainState, walletChain } from './helpers/payment-evidence-wallet-chain.mjs';

function journal(t, approveSendAhead, broadcast) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'confirmation-')));
  const path = join(dir, 'journal.sqlite'), node = walletChain();
  const wallet = createPaymentEvidenceWalletJournal({ path, now: () => 123,
    approveAhead: async () => ({ approval: { release: async () => {} } }),
    signCreate: input => node.signCreate(input), approveSendAhead, broadcast,
    readAccountNonce: async () => node.accountNonce(), readTransactionState: async () => 'pending' });
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); wallet.close(); rmSync(dir, { recursive: true, force: true }); });
  return { db, ask: () => wallet.anchorEvidence(evidenceInput(node.claim)) };
}

test('the confirmation result is saved before the approval is released', async t => {
  let saved, calls = 0;
  const releaseError = new Error('TEST approval release');
  const w = journal(t, async ({ txHash }) => ({ approval: { release() {
    saved = confirmationWait(w.db, txHash);
    throw releaseError;
  } } }), async () => {
    calls++;
    throw Object.assign(new Error('TEST confirmation'), { code: 'confirm_rejected' });
  });
  await assert.rejects(w.ask(), releaseError);
  assert.deepEqual(saved, { code: 'confirm_rejected', count: 0, lastAt: 123 });
  await assert.rejects(w.ask(), { code: 'confirm_rejected' });
  assert.equal(calls, 1);
});

for (const [cut, asked] of [['saved', 0], ['asked', 1]]) {
  test(`a seller killed at its first request (${cut}) waits one interval in the next process and keeps its one signed record`, async t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'confirmation-')));
    const path = join(dir, 'journal.sqlite'), chainFile = join(dir, 'chain.json'), FIRST = 1_000, GAP = 600_000;
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(chainFile, JSON.stringify(newWalletChainState()));
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/first-confirmation-child.mjs', import.meta.url)), cut, path, chainFile, String(FIRST)], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    let at = FIRST;
    const wallet = walletChain({ file: chainFile }), journal = approvingChainJournal(path, wallet, { now: () => at });
    const db = new DatabaseSync(path, { readonly: true });
    t.after(() => { db.close(); journal.close(); });
    const input = evidenceInput(wallet.claim), sent = () => wallet.chain.sent ?? [];
    const ask = () => journal.ensureEvidence({ ...input, expectedJournalId: journal.journalId, authorize: () => true, recheck: async () => {} });
    const rows = () => db.prepare('SELECT tx_hash, superseded_at FROM evidence_creates ORDER BY rowid').all();
    const [{ tx_hash: hash }] = rows();
    assert.deepEqual([sent().length, confirmationWait(db, hash)], [asked, { count: 0, lastAt: FIRST, code: null, waiting: true }]);
    for (const time of [FIRST, FIRST + GAP - 1]) {
      at = time;
      await assert.rejects(ask(), { code: 'outcome_unknown' });
      assert.deepEqual([sent().length, Object.keys(wallet.chain.signed), rows()], [asked, [hash], [{ tx_hash: hash, superseded_at: null }]]);
    }
    if (cut === 'asked') {
      at = FIRST + GAP;
      assert.deepEqual(await ask(), { status: 'submitted', txHash: hash });
      assert.deepEqual([sent(), Object.keys(wallet.chain.signed), rows()], [[hash, hash], [hash], [{ tx_hash: hash, superseded_at: null }]]);
      return;
    }
    // The saved time does not end the record. Once its own proof does, the replacement still waits for the rest of the interval.
    wallet.proveOver(hash);
    await assert.rejects(ask(), { code: 'outcome_unknown', message: /previous CREATE is waiting for its next confirmation/ });
    assert.deepEqual([sent(), Object.keys(wallet.chain.signed), rows()], [[], [hash], [{ tx_hash: hash, superseded_at: null }]]);
    at = FIRST + GAP;
    const { txHash: next } = await ask();
    assert.notEqual(next, hash);
    assert.deepEqual([sent(), rows()], [[next], [{ tx_hash: hash, superseded_at: at }, { tx_hash: next, superseded_at: null }]]);
  });
}

test('a confirmation saved during approval applies before the send', async t => {
  let sends = 0, releases = 0;
  const w = journal(t, async ({ txHash }) => {
    w.db.prepare('INSERT INTO journal_meta VALUES (?, ?)').run(`confirmation-wait:${txHash}`,
      JSON.stringify({ code: 'confirm_rejected', count: 0, lastAt: 123 }));
    return { approval: { release() { releases++; } } };
  }, async () => { sends++; });
  await assert.rejects(w.ask(), { code: 'confirm_rejected' });
  assert.deepEqual([sends, releases], [0, 1]);
});

for (const refusal of ['confirm_rejected', 'outcome_unknown']) {
  test(`due retries keep ${refusal} across other errors and a restart until answered`, async t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'confirmation-')));
    const path = join(dir, 'journal.sqlite'), node = walletChain(), flags = [];
    let at = 1000, failure = refusal, hash;
    const approve = async () => ({ approval: { release: async () => {} } });
    const reopen = () => createPaymentEvidenceWalletJournal({
      path, now: () => at, approveAhead: approve, approveSendAhead: approve,
      signCreate: input => node.signCreate(input),
      readAccountNonce: async () => ({ nonce: node.accountNonce(), blockHeight: 100 }),
      readTransactionState: async ({ txHash }) => node.readState(txHash, 100),
      async broadcast({ txHash }, { afterRefusal }) {
        hash ??= txHash;
        assert.equal(txHash, hash);
        flags.push(afterRefusal);
        if (failure) throw Object.assign(new Error('TEST retry'), {
          code: failure, cause: { confirmationRefused: failure === refusal },
        });
        return { status: 'accepted', txHash };
      },
    });
    let wallet = reopen();
    const db = new DatabaseSync(path, { readonly: true });
    t.after(() => { db.close(); wallet.close(); rmSync(dir, { recursive: true, force: true }); });
    const ask = () => wallet.ensureEvidence({ ...evidenceInput(node.claim), expectedJournalId: wallet.journalId,
      authorize: () => true, recheck: async () => {} });
    for (failure of [refusal, 'approval_required', 'upstream_unavailable', 'node_reply_invalid']) {
      await assert.rejects(ask(), { code: failure });
      assert.deepEqual(confirmationWait(db, hash), { count: 0, lastAt: at, code: refusal });
      wallet.close();
      wallet = reopen();
      const attempts = flags.length;
      at += 599_999;
      await assert.rejects(ask(), { code: refusal });
      assert.equal(flags.length, attempts);
      assert.deepEqual(Object.keys(node.chain.signed), [hash]);
      at++;
    }
    wallet.close();
    wallet = reopen();
    failure = null;
    assert.deepEqual(await ask(), { status: 'submitted', txHash: hash });
    assert.deepEqual(flags, [undefined, true, true, true, true]);
    assert.deepEqual(confirmationWait(db, hash), { count: 0, lastAt: at, code: null });
  });
}
