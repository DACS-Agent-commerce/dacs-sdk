import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, START } from './helpers/payment-time-world.mjs';

test('without an unpaid reader, an old TP-1 pin keeps a slot after expiry only on a two-sided order', async t => {
  for (const paired of [false, true]) {
    const w = connect(':memory:', START);
    t.after(() => w.db.close());
    w.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
      .run(w.accountId, 'TEST', w.accountId, new Date(START).toISOString());
    // Reaching Listing verification proves that the slot was available. Stop there.
    const reached = new Error('reached Listing verification');
    const service = w.serviceFor({ purchaseChecks: null, verifier: { verify() { throw reached; } } });
    w.request = w.open('awaiting_approval', START + 60_000);
    const { terms, state } = w.row();
    delete state.protocol.paymentRequest;
    delete terms.protocol.wireProfile.modules;
    delete terms.protocol.wireProfile.recordWrites;
    terms.protocol.wireProfile.pinVersion = 'previous';
    if (paired) terms.protocol.partyCheck = 'two-sided';
    w.db.prepare('UPDATE operations SET terms = ?, state = ? WHERE id = ?')
      .run(JSON.stringify(terms), JSON.stringify(state), w.request.operationId);
    const shown = service.status(w.accountId, w.request.operationId);
    assert.equal(shown.operation.status, 'awaiting_approval');
    // Phase 0 showed the approval link of an open order whatever pin it was saved under, and never said that it is held.
    assert.equal(typeof shown.approvalUrl === 'string', !paired);
    assert.equal(service.portalEvidence(w.request.operationId, w.request.token).actionable, !paired);
    if (!paired) assert.match(shown.next, /^Open the approval link and approve the exact terms with your wallet\./);
    w.time = START + 60_001;
    const next = service.prepare({ accountId: w.accountId, listingId: terms.listing.listingId, version: 1,
      seller: terms.seller.claim, idempotencyKey: 'TEST-next', walletAddress: w.wallet, protocol: 'dacs-sr2-wallet-agreement' });
    await assert.rejects(next, paired ? { code: 'unpaid_purchase_account_limit' } : reached);
  }
});
