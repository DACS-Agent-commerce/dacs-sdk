import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createPaymentEvidenceWalletJournal } from '../src/dacs/payment-evidence-wallet-journal.mjs';
import { evidenceInput, walletChain } from './helpers/payment-evidence-wallet-chain.mjs';

test('a proven end frees the saved number only with a readable lower account number', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-number-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [label, read, free] of [
    ['unavailable', () => { throw new Error('TEST read unavailable'); }, null],
    ['unreadable', () => ({ nonce: '0' }), null],
    ['used', () => 1, 0],
    ['unused', () => ({ nonce: 0, blockHeight: 40 }), 1],
  ]) {
    const path = join(dir, label + '.sqlite'), node = walletChain(), input = evidenceInput(node.claim);
    let recovered = false;
    const journal = createPaymentEvidenceWalletJournal({
      path, signCreate: (asked) => node.signCreate(asked, { nonce: 1 }), broadcast: async () => {},
      readAccountNonce: async () => recovered ? 0 : read(), readTransactionState: async ({ txHash }) => node.readState(txHash),
    });
    try {
      const { txHash } = await journal.anchorEvidence(input);
      node.proveOver(txHash);
      if (free === null) {
        await assert.rejects(journal.reconcilePaymentEvidence(input), { code: 'wallet_journal_conflict', message: /account nonce could not be read/ }, label);
        const held = new Database(path, { readonly: true });
        try {
          assert.deepEqual(held.prepare('SELECT tx_hash, superseded_at FROM evidence_creates').all(), [{ tx_hash: txHash, superseded_at: null }]);
        } finally { held.close(); }
        recovered = true;
      }
      assert.equal((await journal.reconcilePaymentEvidence(input)).status, 'unsigned', label);
      if (recovered) {
        const replacement = await journal.anchorEvidence(input);
        assert.notEqual(replacement.txHash, txHash);
        assert.equal(node.chain.signed[replacement.txHash], 1);
        assert.equal(Object.keys(node.chain.signed).length, 2);
      }
    } finally { journal.close(); }
    const db = new Database(path, { readonly: true });
    try {
      const row = db.prepare('SELECT nonce, nonce_free FROM evidence_creates WHERE superseded_at IS NOT NULL').get();
      assert.deepEqual(row, { nonce: 1, nonce_free: free ?? 1 }, label);
    } finally { db.close(); }
  }
});
