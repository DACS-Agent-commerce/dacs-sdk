import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { world, delegatedPurchase, FIXTURE_RECEIPT_LIMITS } from './helpers/wire-client-fixture.mjs';

const { approvalRenewalOf } = await import('../src/dacs/protocol-purchases.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { registerWalletBinding } = await import('../src/wallet/journal-identity.mjs');
const digest = value => sha256Hex(canonicalize(value));

test('ordinary approval recovery checks the journal and saved values without a retained begin record', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ordinary-approval-'));
  const journal = openDurableWalletJournal({ path: join(dir, 'wallet.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const w = await world(t);
  registerWalletBinding(w.binding, journal, w.buyer.claim);
  for (let i = 0; i < 2; i++) {
    const p = await delegatedPurchase(t, w, { paid: true, walletJournal: journal, status: 'awaiting_approval' });
    const row = p.get(), { terms, termsHash, state, status } = row;
    const { profile, recordDigest, local: { endpoint, transportAuthority } } = w.binding;
    const saved = state.protocol.sessionBegin.approvalSnapshot;
    assert.equal(saved.buyer, w.buyer.claim);
    assert.equal(state.protocol.sellerRequests, undefined);
    saved.bindingDigest = digest({ previousConnection: row.id });
    saved.recoveryDigest = digest({ journalId: journal.journalId, buyer: saved.buyer, profile, recordDigest, endpoint, transportAuthority });
    saved.valuesDigest = digest({ terms, termsHash, feeLimits: { feeCeilingOs: '50000000000', ...FIXTURE_RECEIPT_LIMITS } });
    p.ops.transition(row.id, status, status, { state, event: 'TEST-previous-connection' });
    const check = () => approvalRenewalOf(p.service, p.get());
    assert.equal(check(), null);
    p.reopen();
    assert.equal(check(), null);
    p.db.prepare("UPDATE operations SET terms_hash=? WHERE id=?").run(digest('another approval'), row.id);
    assert.throws(check, { code: 'approval_scope_changed' });
    assert.equal(p.get().status, status);
  }
});
